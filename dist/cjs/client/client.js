"use strict";
// Client facade: wires transport -> Noise session -> pairing machine ->
// signal provider into one host-facing client, plus the SessionPort the
// domain services (L5) will build on.
//
// HB-1026: the server session stanzas are handled internally — the
// pair-device iq (answered with an iq result, its refs drive the QR
// challenge chain), success, failure and stream:error. Before this the
// facade announced `open` right after the handshake and swallowed
// those stanzas: no QR was ever issued, a server refusal was invisible,
// and the server closed the idle session on its own timer (~30s while
// pairing, ~55s registered). supplyChallenge() / completePairing()
// remain as the host-driven pairing port; the pairing-CODE channel is
// implemented from recorded protocol facts in
// spec/catalog-fragments/p2-pairing.md (see PairingCodeManager).
Object.defineProperty(exports, "__esModule", { value: true });
exports.createClient = void 0;
const node_crypto_1 = require("node:crypto");
const bus_js_1 = require("../bus/bus.js");
const identity_js_1 = require("../identity/identity.js");
const index_js_1 = require("../kernel/codec/index.js");
const errors_js_1 = require("../kernel/errors.js");
const creds_js_1 = require("../kernel/session/creds.js");
const crypto_js_1 = require("../kernel/session/crypto.js");
const noise_js_1 = require("../kernel/session/noise.js");
const pairing_js_1 = require("../kernel/session/pairing.js");
const pairing_code_js_1 = require("../kernel/session/pairing-code.js");
const transport_js_1 = require("../kernel/transport/transport.js");
const ws_transport_js_1 = require("../kernel/transport/ws-transport.js");
const index_js_2 = require("../signal/index.js");
const iq_js_1 = require("../services/iq.js");
const notifications_js_1 = require("../services/notifications.js");
const bounded_map_js_1 = require("../store/bounded-map.js");
const payload_js_1 = require("./payload.js");
const wa_version_js_1 = require("./wa-version.js");
/**
 * The Origin header value the gateway requires on the WebSocket
 * upgrade (HB-962), recorded as a wire fact in
 * spec/protocol-strings-audit.md: an upgrade without this header is
 * refused before the Noise handshake, so no connection can ever start.
 */
const DEFAULT_WS_ORIGIN = 'https://web.whatsapp.com';
/**
 * Route credentials that came out of a store through the single
 * normalization point (invariant B), exactly like initialCreds and
 * fresh material. A store is host code: its output may be a hand-built
 * or corrupted object despite the Credentials type, so the pair shape
 * is guarded before anything is dereferenced — a corrupt load fails
 * with a structured SessionError naming the field, never a raw
 * TypeError deep inside the handshake, and never a silent pass.
 */
const normalizeLoadedCreds = (stored) => {
    const identityKey = stored && typeof stored === 'object' ? stored.identityKey : undefined;
    const noiseKey = stored && typeof stored === 'object' ? stored.noiseKey : undefined;
    if (!stored ||
        typeof stored !== 'object' ||
        !identityKey ||
        typeof identityKey !== 'object' ||
        !noiseKey ||
        typeof noiseKey !== 'object') {
        throw new errors_js_1.SessionError('bad-credentials', 'credentials loaded from the store are missing the identityKey or noiseKey pair');
    }
    const identityPublic = identityKey.publicKey;
    const identityPrivate = identityKey.privateKey;
    const noisePublic = noiseKey.publicKey;
    const noisePrivate = noiseKey.privateKey;
    const registrationId = stored.registrationId;
    const me = stored.me;
    const advSecretKey = stored.advSecretKey;
    const accountDetails = stored.accountDetails;
    const provisionalPairing = (0, pairing_code_js_1.hasProvisionalPairingMarkers)(stored);
    return (0, creds_js_1.normalizeCredentials)({
        identityKey: { public: identityPublic, private: identityPrivate },
        noiseKey: { public: noisePublic, private: noisePrivate },
        registrationId,
        ...(me && !provisionalPairing ? { me } : {}),
        ...(advSecretKey !== undefined ? { advSecretKey } : {}),
        ...(accountDetails !== undefined ? { accountDetails } : {})
    });
};
/**
 * HB-924: does a late-landing save already carry the SAME identity
 * as the live credentials? Compared by content (registration id,
 * account, provisional marker, identity key) because snapshots are
 * copies — a reference check would never match.
 */
const sameCredsIdentity = (a, b) => {
    if (a.registrationId !== b.registrationId || a.me?.id !== b.me?.id || a.pairingCode !== b.pairingCode) {
        return false;
    }
    const aKey = a.identityKey.publicKey;
    const bKey = b.identityKey.publicKey;
    return aKey.byteLength === bKey.byteLength && aKey.every((byte, index) => byte === bKey[index]);
};
const publicCredsView = (creds) => {
    return {
        registrationId: creds.registrationId,
        ...(creds.me ? { me: { ...creds.me } } : {}),
        identityKeyPublic: Buffer.from(creds.identityKey.publicKey),
        noiseKeyPublic: Buffer.from(creds.noiseKey.publicKey),
        advSecretPresent: creds.advSecretKey !== undefined,
        accountDetailsPresent: creds.accountDetails !== undefined
    };
};
const PENDING_QUERY_LIMIT = 1000;
const DEFAULT_QUERY_TIMEOUT_MS = 10_000;
const MAX_QUERY_TIMEOUT_MS = 120_000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 30_000;
const DEFAULT_CREDS_LOAD_TIMEOUT_MS = 10_000;
/** Default bound on one tracked send's confirmed write (HB-891 addendum 1); see the ClientOptions field. */
const DEFAULT_SEND_TIMEOUT_MS = 30_000;
const EARLY_FRAME_LIMIT = 64;
/** Total byte cap for parked pre-handshake frames (HB-734): a count cap alone lets 64 maximum-size frames park ~640 MiB. Mirrors the 16 MiB wire bound. */
const EARLY_FRAME_MAX_BYTES = 16 * 1024 * 1024;
/** Server JID the pre-key iq namespace is addressed to (wire fact; inbound results carry from '@s.whatsapp.net' — the response binding normalizes the spelling, HB-1029). */
const SERVER_JID = 's.whatsapp.net';
const DEFAULT_KEEP_ALIVE_MS = 25_000;
const MAX_KEEP_ALIVE_MS = 3_600_000;
/** Server-side one-time pre-key count at or above which no upload is needed (HB-528). */
const PREKEY_SUFFICIENT_COUNT = 30;
/** One-time pre-keys minted per replenishment upload (HB-528). */
const PREKEY_UPLOAD_COUNT = 30;
/** Largest pre-key list a provider bundle may carry into an upload (HB-895 addendum 8, invariant A). */
const PREKEY_BUNDLE_MAX_ENTRIES = 1000;
const DEFAULT_SIGNED_PREKEY_ROTATION_MS = 24 * 60 * 60 * 1000;
/** First QR ref lifetime; later refs rotate faster (HB-1026). */
const DEFAULT_QR_FIRST_TIMEOUT_MS = 60_000;
const DEFAULT_QR_TIMEOUT_MS = 20_000;
/** Bounded ref queue: a hostile or retrying server cannot grow it without limit (invariant A). */
const QR_REF_LIMIT = 32;
/** Per-ref character cap: a pairing ref is a short opaque token; an unbounded ref would ride verbatim into the QR payload (HB-1032). */
const QR_REF_MAX_CHARS = 1024;
/** Total queued-ref character cap, so the queue bound is a byte bound too, not only a count bound (HB-1032, invariant A). */
const QR_REF_QUEUE_MAX_CHARS = QR_REF_LIMIT * QR_REF_MAX_CHARS;
/**
 * Pairing QR payload prefix (wire fact, recorded in
 * spec/protocol-strings-audit.md): the phone scanner only accepts the
 * challenge in this exact shape.
 */
const PAIRING_QR_PREFIX = 'https://wa.me/settings/linked_devices#';
/** Companion platform segment of the QR payload for the default web presentation (wire fact). */
const DEFAULT_COMPANION_PLATFORM_ID = 1;
/** Largest delay a platform timer accepts without overflowing to ~1ms. */
const MAX_TIMER_MS = 2_147_483_647;
/** HB-1035 addendum 2: one offline_batch request per drain window; previews repeating inside it coalesce. */
const OFFLINE_BATCH_COALESCE_MS = 30_000;
/**
 * HB-1035 addendum 2: bound on waiting for async stanza handlers to
 * settle before the core ack goes out anyway — the ack means the
 * stanza was processed, but a handler that never settles must not
 * strand the ack (and the server's redelivery state) forever.
 */
const ACK_SETTLE_BOUND_MS = 5_000;
/** Non-blank wire attribute: a string with at least one non-whitespace character. */
const isNonBlankAttr = (value) => typeof value === 'string' && value.trim().length > 0;
/**
 * HB-1032: server session stanzas (pair-device/pair-success iq,
 * success, failure, stream:error) are only authoritative from the
 * server itself. An absent/empty `from`, or the bare server JID in
 * either spelling (HB-1029), is the server; any peer `from` — or a
 * non-string one — is not, however well-formed the stanza looks.
 */
const isServerStanza = (node) => {
    const from = node.attrs?.from;
    if (from === undefined) {
        return true;
    }
    if (typeof from !== 'string') {
        return false;
    }
    const bare = from.startsWith('@') ? from.slice(1) : from;
    return bare.trim().length === 0 || bare === SERVER_JID;
};
/**
 * HB-1032: a server close code is plain decimal digits in
 * [400, 599]; Number() also accepted hex/exponent spellings
 * ('0x191' read as 401), fabricating a verdict the server never
 * sent. Anything else is the generic 500.
 */
const parseServerCloseCode = (raw) => {
    if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
        return 500;
    }
    const code = Number(raw);
    return Number.isSafeInteger(code) && code >= 400 && code <= 599 ? code : 500;
};
const sanitizeKeyId = (value) => {
    return Number.isFinite(value) ? Math.trunc(value) : 0;
};
/** Unsigned 32-bit big-endian encoding of a wire integer field. */
const u32be = (value) => {
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setUint32(0, sanitizeKeyId(value) >>> 0, false);
    return bytes;
};
/** Unsigned 24-bit big-endian encoding of a wire key-id field. */
const u24be = (value) => {
    const sanitized = sanitizeKeyId(value);
    // HB-915: the mask used to truncate an id above 2^24 in
    // silence — the server then registered the WRONG id, and a
    // peer's pkmsg naming the truncated id loaded a different
    // live key, failing with Bad MAC. The provider contract
    // allows ids up to 2^31-1, so an id that does not fit the
    // 24-bit wire field is refused loudly instead of truncated.
    if (sanitized < 0 || sanitized > 0xff_ffff) {
        throw new errors_js_1.SessionError('invalid-key-id', `a wire key id must fit in 24 bits, got ${sanitized}`, { keyId: sanitized });
    }
    return Uint8Array.of((sanitized >>> 16) & 0xff, (sanitized >>> 8) & 0xff, sanitized & 0xff);
};
const sanitizeKeepAliveMs = (value) => {
    const sanitized = sanitizePositiveMs(value);
    return sanitized === undefined ? DEFAULT_KEEP_ALIVE_MS : Math.min(sanitized, MAX_KEEP_ALIVE_MS);
};
const sanitizePrewarmDelayMs = (value) => {
    if (value === undefined || !Number.isFinite(value) || value < 0) {
        return 0;
    }
    return Math.min(Math.round(value), MAX_TIMER_MS);
};
const sanitizeRotationMs = (value) => {
    if (value === undefined || !Number.isFinite(value)) {
        return DEFAULT_SIGNED_PREKEY_ROTATION_MS;
    }
    if (value <= 0) {
        return 0;
    }
    // HB-547 add. 3: a positive fraction below 0.5 must not round
    // to 0 and silently disable rotation; explicit 0 above disables.
    return Math.min(Math.max(1, Math.round(value)), MAX_TIMER_MS);
};
const sanitizeFlushTimeout = (value) => {
    if (value === undefined || !Number.isFinite(value)) {
        return 5000;
    }
    return Math.min(30_000, Math.max(0, Math.round(value)));
};
/**
 * The reassembler deadline (HB-527 add.1): undefined keeps the 30 s
 * default, an explicit 0 disables the deadline, anything else is a
 * positive finite value clamped to the 32-bit timer range.
 */
const sanitizePartialFrameTimeoutMs = (value) => {
    if (value === undefined || !Number.isFinite(value)) {
        return undefined;
    }
    if (value <= 0) {
        return 0;
    }
    // HB-547 add. 3: floor positive fractions at 1 ms; explicit 0
    // above remains the documented disable.
    return Math.min(Math.max(1, Math.round(value)), MAX_TIMER_MS);
};
const sanitizePositiveMs = (value) => {
    // Clamped to the 32-bit timer range (HB-542): an unclamped value above
    // MAX_TIMER_MS overflows Node's setTimeout to ~1ms, so a huge
    // connectTimeoutMs would abort the handshake almost immediately
    // instead of waiting. The keep-alive caller caps further to 1 hour.
    // HB-547 add. 3: floor positive fractions at 1 ms — 0.4 used
    // to round to a 0 ms timeout/keepalive.
    return value !== undefined && Number.isFinite(value) && value > 0
        ? Math.min(Math.max(1, Math.round(value)), MAX_TIMER_MS)
        : undefined;
};
/**
 * The shape a factory result must have before the client may store,
 * subscribe to, or tear it down (HB-797): an object carrying every
 * function member the client dereferences without a guard — the
 * connect/subscribe/teardown surface plus the plain send. Anything
 * else (null, `{}`, a partial object) is a failed attempt, never a
 * transport — the same discipline the reconnect manager applies to
 * its factory results (HB-791). `sendTracked` is deliberately NOT
 * required: it is an optional member the client already degrades
 * around (HB-526), so its absence is a valid transport, not an
 * invalid one.
 */
const hasTransportShape = (value) => {
    if (value === null || typeof value !== 'object') {
        return false;
    }
    const candidate = value;
    return (typeof candidate.connect === 'function' &&
        typeof candidate.send === 'function' &&
        typeof candidate.close === 'function' &&
        typeof candidate.dispose === 'function' &&
        typeof candidate.onData === 'function' &&
        typeof candidate.onClose === 'function' &&
        typeof candidate.onError === 'function');
};
/**
 * Validate the RESOLVED value of a signal provider's
 * ownPreKeyBundle call (HB-895 add. 5): the boundary wraps guard
 * how the call ends (sync throw, async rejection, timeout) but
 * never inspected what it resolved WITH, so a host provider
 * resolving `{}`, `null` or `{ signedPreKey: undefined }` reached
 * the derefs in runHandshake / the pre-key passes as a raw
 * TypeError. Key bytes accept both wire forms used in this tree
 * (raw 32-byte and 0x05-prefixed 33-byte public keys).
 */
function assertOwnPreKeyBundleShape(bundle, requirePreKeys = false) {
    const fail = (what) => {
        throw new errors_js_1.SessionError('prekey-bundle-failed', `the signal provider resolved "ownPreKeyBundle" with a malformed bundle: ${what}`);
    };
    if (bundle === null || typeof bundle !== 'object') {
        fail('the bundle is not an object');
    }
    const candidate = bundle;
    const signed = candidate.signedPreKey;
    if (signed === null || typeof signed !== 'object') {
        fail('signedPreKey is not an object');
    }
    const spk = signed;
    if (typeof spk.keyId !== 'number' || !Number.isInteger(spk.keyId) || spk.keyId < 0 || spk.keyId > 2_147_483_647) {
        fail('signedPreKey.keyId is not a valid key id');
    }
    if (spk.keyPair === null || typeof spk.keyPair !== 'object') {
        fail('signedPreKey.keyPair is not an object');
    }
    const publicKey = spk.keyPair.publicKey;
    if (!(publicKey instanceof Uint8Array) || (publicKey.length !== 32 && publicKey.length !== 33)) {
        fail('signedPreKey.keyPair.publicKey is not a 32/33-byte key');
    }
    if (!(spk.signature instanceof Uint8Array) || spk.signature.length !== 64) {
        fail('signedPreKey.signature is not a 64-byte signature');
    }
    if (!Array.isArray(candidate.preKeys)) {
        fail('preKeys is not an array');
    }
    // HB-895 addendum 8: the entries themselves were never inspected,
    // so a malformed pre-key rode into the upload stanza (keyId
    // sanitized to 0, a 3-byte value) under a fabricated 'uploaded'
    // success, and a null entry degraded to an unstructured
    // 'unknown'. Every entry is judged like the signed pre-key.
    // An empty list is only a failure when the caller asked the
    // provider to mint one-time keys (requirePreKeys): the
    // zero-count passes legitimately carry none.
    const preKeys = candidate.preKeys;
    if (requirePreKeys && preKeys.length === 0) {
        fail('preKeys is empty but one-time keys were requested');
    }
    if (preKeys.length > PREKEY_BUNDLE_MAX_ENTRIES) {
        fail('preKeys carries more entries than a bundle may publish');
    }
    for (const entry of preKeys) {
        if (entry === null || typeof entry !== 'object') {
            fail('a preKeys entry is not an object');
        }
        const preKey = entry;
        if (typeof preKey.keyId !== 'number' || !Number.isInteger(preKey.keyId) || preKey.keyId < 0 || preKey.keyId > 2_147_483_647) {
            fail('a preKeys entry keyId is not a valid key id');
        }
        if (preKey.keyPair === null || typeof preKey.keyPair !== 'object') {
            fail('a preKeys entry keyPair is not an object');
        }
        const entryPublicKey = preKey.keyPair.publicKey;
        if (!(entryPublicKey instanceof Uint8Array) || (entryPublicKey.length !== 32 && entryPublicKey.length !== 33)) {
            fail('a preKeys entry publicKey is not a 32/33-byte key');
        }
    }
}
/** Deep-copy raw seed credentials out of caller reach without validating them (see constructor). */
const snapshotRawCredentials = (raw) => {
    if (!raw || typeof raw !== 'object') {
        return raw;
    }
    const copyMaterial = (value) => (value instanceof Uint8Array ? Buffer.from(value) : value);
    const copyPair = (pair) => {
        if (!pair || typeof pair !== 'object') {
            return pair;
        }
        const record = pair;
        const publicMaterial = record.public;
        const privateMaterial = record.private;
        return { public: copyMaterial(publicMaterial), private: copyMaterial(privateMaterial) };
    };
    const identityKey = raw.identityKey;
    const noiseKey = raw.noiseKey;
    const registrationId = raw.registrationId;
    const me = raw.me;
    const advSecretKey = raw.advSecretKey;
    const accountDetails = raw.accountDetails;
    const pairingCode = raw.pairingCode;
    const pairingEphemeralKeyPair = raw.pairingEphemeralKeyPair;
    const pairingCodeRef = raw.pairingCodeRef;
    const pairingCodeGeneratedAt = raw.pairingCodeGeneratedAt;
    return {
        identityKey: copyPair(identityKey),
        noiseKey: copyPair(noiseKey),
        registrationId,
        ...(me !== undefined
            ? { me: me && typeof me === 'object' ? { id: me.id, ...(me.name !== undefined ? { name: me.name } : {}) } : me }
            : {}),
        ...(advSecretKey !== undefined ? { advSecretKey: copyMaterial(advSecretKey) } : {}),
        ...(accountDetails !== undefined ? { accountDetails: copyMaterial(accountDetails) } : {}),
        ...(pairingCode !== undefined ? { pairingCode } : {}),
        ...(pairingEphemeralKeyPair !== undefined
            ? { pairingEphemeralKeyPair: copyPair(pairingEphemeralKeyPair) }
            : {}),
        ...(pairingCodeRef !== undefined ? { pairingCodeRef: copyMaterial(pairingCodeRef) } : {}),
        ...(pairingCodeGeneratedAt !== undefined ? { pairingCodeGeneratedAt } : {})
    };
};
class ClientFacade {
    events = new bus_js_1.TypedBus();
    signal;
    identity = new identity_js_1.IdentityMap();
    url;
    credsStore;
    initialCreds;
    transportFactory;
    routingInfo;
    payloadOptions;
    versionResolver;
    versionResolution;
    pairingMode;
    connectTimeoutMs;
    partialFrameTimeoutMs;
    credsLoadTimeoutMs;
    sendTimeoutMs;
    keepAliveIntervalMs;
    signedPreKeyRotationMs;
    prewarmDelayMs;
    flushTimeoutMs;
    pairingCodeTimeoutMs;
    qrTimeoutMs;
    pairingCodeManager;
    reconnectEnabled;
    certRootPublicKey;
    certRootSerial;
    certNowSeconds;
    machine = new pairing_js_1.PairingMachine();
    pendingIds = new Set();
    pending = new bounded_map_js_1.BoundedMap({
        maxEntries: PENDING_QUERY_LIMIT,
        onEvict: (id, entry) => {
            // The evicted query is settled here, at eviction time: its
            // timer is cleared, its id leaves the gate set, and its
            // promise rejects with a structured error instead of hanging
            // until the timeout fires. Without this, the gate set and
            // the map desync — a later response for the id is swallowed
            // and a re-issued query is falsely rejected as a duplicate.
            clearTimeout(entry.timer);
            this.pendingIds.delete(id);
            entry.reject(new errors_js_1.SessionError('query-evicted', `query "${id}" was evicted by a newer pending query`, { id }));
        }
    });
    nodeHandlers = new Map();
    reconnectTimer;
    transport;
    transportOffs = [];
    cipher;
    reassembler = this.createReassembler();
    earlyFrames = [];
    earlyFramesBytes = 0;
    frameWaiter;
    currentCreds;
    credsLoaded = false;
    isOpen = false;
    ended = false;
    /** Reject callbacks of tracked sends still awaiting their socket write (HB-526); settled entries remove themselves, close/end reject the rest. */
    pendingSends = new Set();
    /** In-flight pre-key replenishment pass; concurrent triggers share it (HB-528). */
    preKeyUploadInFlight;
    /**
     * Serializes every mint-then-upload pre-key pass (replenishment and
     * signed pre-key rotation alike): two passes running concurrently
     * could mint bundles in one order and upload them in another,
     * leaving the server holding the older signed pre-key while the
     * local store holds the newer one. The chain itself never rejects.
     */
    preKeyPassChain = Promise.resolve();
    /** True while a completePairing call is between its state transition and registration; a second concurrent call is refused instead of racing the first one's store write. */
    pairingCompletionInFlight = false;
    /** Signed pre-key rotation timer; owned here, cleared by end() (HB-528). */
    rotationTimer;
    /**
     * HB-1023: application-level keepalive timer. The transport's
     * WebSocket ping frames alone do not hold the session — the
     * server drops a connection that sends no iq ping for roughly
     * two keepalive intervals (~55s at the 25s default), which is
     * how a freshly registered session died with close 428 a
     * minute after opening. Owned here so every transport path
     * (default factory or host-supplied) gets it; started when
     * the session opens, stopped on close/end.
     */
    keepAliveTimer;
    /** HB-1026: queued pair-device refs awaiting their QR turn; bounded by QR_REF_LIMIT. */
    qrRefs = [];
    /** HB-1026: QR rotation timer; owned here, stopped on close/end/registered. */
    qrTimer;
    /** HB-1026: true while a QR chain is cycling, so a duplicate pair-device appends refs instead of starting a second chain. */
    qrChainActive = false;
    /** HB-1026: server clock offset learned from success/pair stanzas, for the unified-session id. */
    serverTimeOffsetMs = 0;
    /**
     * HB-1035 addendum 2: wall-clock of the last offline_batch drain
     * request; repeated offline_preview stanzas inside one drain
     * window coalesce into that single request instead of one batch
     * per preview. An ib/offline stanza (drain complete) or the
     * window lapsing re-arms it.
     */
    offlineBatchRequestedAt = 0;
    /** HB-1026: structured close the server asked for (failure/stream:error/QR exhaustion), consumed by onTransportClosed so the host sees the real code/reason. */
    pendingServerClose;
    /** Wall-clock of the last inbound transport data on the attached transport (HB-1023 liveness). */
    lastInboundAt = 0;
    /**
     * The single scheduled warm-up job (spec resource-budget.md,
     * Prewarm row: exactly 1 active job per client). `scheduled` jobs
     * hold the owned start timer and can still be replaced or
     * cancelled; `running` jobs wrap the in-flight connect attempt and
     * settle with it. The job promise never rejects — outcomes are
     * reported on the 'prewarm' event — so a dropped prewarm() call
     * can never become an orphan rejection.
     */
    prewarmJob;
    // Set by the decrypt/framing failure sites before they close the
    // transport: WsTransport.close() marks the close expected, so without
    // this flag onTransportClosed could not tell a failure close from a
    // clean host shutdown (HB-525). Consumed (read-and-cleared) by
    // onTransportClosed; also cleared when a fresh attempt starts, so a
    // close event that never arrives cannot poison the next transport.
    failureClose = false;
    /** The in-flight end() teardown, shared by concurrent end() callers (HB-886); cleared when it settles. */
    endInFlight;
    /** HB-924: the live credentials object a late-save repair already re-persisted, so a stalling store cannot spin a repair chain. */
    lastSaveRepair;
    /**
     * The underlying credential-store saves currently in flight
     * (HB-944 / HB-948 family): a save whose race is still parked —
     * or that already lost its timeout race, or a fire-and-forget
     * repair save — keeps writing in the background, and end() must
     * not return while any of them can still land over a successor
     * client's credentials in a shared store. performEnd() awaits
     * this set to quiescence, the same gate the pairing-code
     * manager's dispose() applies to its own saves.
     */
    credsSavesInFlight = new Set();
    /** Serializes tracked sends so a frame is encrypted only after the previous frame's handoff settles (HB-891); the chain never rejects. */
    trackedSendChain = Promise.resolve();
    /**
     * Set when a send's handoff failed after its frame was encrypted
     * (HB-891): the Noise send counter advanced past a frame the peer
     * never received, so every further send on this cipher would fail
     * AEAD at the peer while appearing to succeed here. Sends refuse
     * while it stands; onTransportClosed and each fresh attempt clear
     * it, and the poison path closes the transport so the close path
     * re-handshakes on a fresh cipher.
     */
    sendPoisoned = false;
    connectInFlight;
    /** Serializes pairing-window writes so they land in issue order (HB-732); the chain never rejects. */
    pairingWindowWriteChain = Promise.resolve();
    /** The default signal provider this client created (and may therefore seed from the loaded creds, HB-733); undefined when the host supplied its own provider. */
    ownedSignalProvider;
    /** True when currentCreds carry a server-issued registration whose store save FAILED in finishPairing (HB-750 addendum): the identity exists only in memory, so a reconnect must persist it before it may promote the session to registered. */
    unpersistedRegistration = false;
    /** A signed pre-key rotation minted a new key while the transport was down: the key is stored locally but was never published, so the next replenishment pass must upload even when the server count looks sufficient (HB-705). */
    unpublishedSignedRotation = false;
    constructor(options) {
        if (!options || typeof options !== 'object') {
            throw new errors_js_1.ConfigError('bad-client-options', 'createClient requires a non-empty url');
        }
        // HB-1004 add. 5/14: read every option once into a local,
        // validate that local, and store a snapshot of it. Getters
        // answering validly for validation and differently for the
        // assignment (url -> '', credsStore -> {}) used to defeat
        // construction validation, and live options/headers/bytes/
        // payloadOptions/backoff objects mutated between reconnects
        // rewrote a client already in service.
        const url = options.url;
        const credsStoreOption = options.credsStore;
        const initialCredsOption = options.initialCreds;
        const signalProviderOption = options.signalProvider;
        const transportFactoryOption = options.transportFactory;
        const headersOption = options.headers;
        const routingInfoOption = options.routingInfo;
        const payloadOptionsOption = options.payloadOptions;
        const fetchLatestVersionOption = options.fetchLatestVersion;
        const pairingModeOption = options.pairingMode;
        const pairingCodeTimeoutMsOption = options.pairingCodeTimeoutMs;
        const qrTimeoutMsOption = options.qrTimeoutMs;
        const connectTimeoutMsOption = options.connectTimeoutMs;
        const credsLoadTimeoutMsOption = options.credsLoadTimeoutMs;
        const sendTimeoutMsOption = options.sendTimeoutMs;
        const keepAliveIntervalMsOption = options.keepAliveIntervalMs;
        const partialFrameTimeoutMsOption = options.partialFrameTimeoutMs;
        const signedPreKeyRotationMsOption = options.signedPreKeyRotationMs;
        const prewarmDelayMsOption = options.prewarmDelayMs;
        const flushTimeoutMsOption = options.flushTimeoutMs;
        const reconnectOption = options.reconnect;
        const certRootPublicKeyOption = options.certRootPublicKey;
        const certRootSerialOption = options.certRootSerial;
        const certNowSecondsOption = options.certNowSeconds;
        // HB-1018 addendum 7: a whitespace-only (or whitespace-bearing)
        // url is no address — it used to pass the length-only guard and
        // fail later as an opaque connect error.
        if (typeof url !== 'string' || url.trim().length === 0 || /\s/.test(url)) {
            throw new errors_js_1.ConfigError('bad-client-options', 'createClient requires a non-empty url');
        }
        this.url = url;
        if (credsStoreOption !== undefined) {
            const store = credsStoreOption;
            const load = store && typeof store === 'object' ? store.load : undefined;
            const save = store && typeof store === 'object' ? store.save : undefined;
            const clear = store && typeof store === 'object' ? store.clear : undefined;
            const loadPairingWindow = store && typeof store === 'object' ? store.loadPairingWindow : undefined;
            const savePairingWindow = store && typeof store === 'object' ? store.savePairingWindow : undefined;
            const clearPairingWindow = store && typeof store === 'object' ? store.clearPairingWindow : undefined;
            if (typeof load !== 'function' || typeof save !== 'function') {
                throw new errors_js_1.ConfigError('invalid-creds-store', 'createClient credsStore must be a CredsStore with load/save functions');
            }
            this.credsStore = {
                load: () => load.call(store),
                save: (creds) => save.call(store, creds),
                clear: typeof clear === 'function' ? () => clear.call(store) : async () => { },
                ...(typeof loadPairingWindow === 'function'
                    ? { loadPairingWindow: () => loadPairingWindow.call(store) }
                    : {}),
                ...(typeof savePairingWindow === 'function'
                    ? { savePairingWindow: (window) => savePairingWindow.call(store, window) }
                    : {}),
                ...(typeof clearPairingWindow === 'function'
                    ? { clearPairingWindow: () => clearPairingWindow.call(store) }
                    : {})
            };
        }
        else {
            this.credsStore = new creds_js_1.MemoryCredsStore();
        }
        // Snapshot seed creds at construction (HB-1004 add. 5): the
        // stored copy is ours, so later mutation of the caller's raw
        // object (or its key bytes) cannot change the identity we
        // connect with. Normalization itself stays on the load path
        // (HB-567): an invalid seed must fail connect attempts and
        // consume the attempt budget, not throw at construction.
        this.initialCreds = initialCredsOption === undefined ? undefined : snapshotRawCredentials(initialCredsOption);
        if (signalProviderOption) {
            this.signal = signalProviderOption;
            this.ownedSignalProvider = undefined;
        }
        else {
            const provider = new index_js_2.EngineSignalProvider();
            this.signal = provider;
            this.ownedSignalProvider = provider;
        }
        const headersSnapshot = headersOption ? { ...headersOption } : {};
        this.transportFactory =
            transportFactoryOption ??
                ((transportUrl) => new ws_transport_js_1.WsTransport({
                    url: transportUrl,
                    headers: { Origin: DEFAULT_WS_ORIGIN, ...headersSnapshot },
                    keepAliveMs: this.keepAliveIntervalMs,
                    ...(this.connectTimeoutMs !== undefined ? { connectTimeoutMs: this.connectTimeoutMs } : {}),
                    ...(this.partialFrameTimeoutMs !== undefined ? { partialFrameTimeoutMs: this.partialFrameTimeoutMs } : {})
                }));
        this.routingInfo = routingInfoOption instanceof Uint8Array ? Buffer.from(routingInfoOption) : routingInfoOption;
        this.payloadOptions = (0, payload_js_1.snapshotClientPayloadOptions)(payloadOptionsOption ?? {});
        this.versionResolver = (0, wa_version_js_1.createConnectVersionResolver)(fetchLatestVersionOption !== undefined ? { fetchLatest: fetchLatestVersionOption } : {});
        if (pairingModeOption !== undefined && pairingModeOption !== 'scan' && pairingModeOption !== 'code') {
            throw new errors_js_1.ConfigError('bad-pairing-mode', `pairingMode must be "scan" or "code", got ${String(pairingModeOption)}`);
        }
        this.pairingMode = pairingModeOption ?? 'scan';
        this.connectTimeoutMs = sanitizePositiveMs(connectTimeoutMsOption);
        this.partialFrameTimeoutMs = sanitizePartialFrameTimeoutMs(partialFrameTimeoutMsOption);
        this.credsLoadTimeoutMs = sanitizePositiveMs(credsLoadTimeoutMsOption) ?? DEFAULT_CREDS_LOAD_TIMEOUT_MS;
        this.sendTimeoutMs = sanitizePositiveMs(sendTimeoutMsOption) ?? DEFAULT_SEND_TIMEOUT_MS;
        this.keepAliveIntervalMs = sanitizeKeepAliveMs(keepAliveIntervalMsOption);
        this.signedPreKeyRotationMs = sanitizeRotationMs(signedPreKeyRotationMsOption);
        this.prewarmDelayMs = sanitizePrewarmDelayMs(prewarmDelayMsOption);
        this.flushTimeoutMs = sanitizeFlushTimeout(flushTimeoutMsOption);
        const reconnectEnabledOption = reconnectOption && typeof reconnectOption === 'object' ? reconnectOption.enabled : undefined;
        const reconnectBackoffOption = reconnectOption && typeof reconnectOption === 'object' ? reconnectOption.backoff : undefined;
        const reconnectBaseMs = reconnectBackoffOption && typeof reconnectBackoffOption === 'object' ? reconnectBackoffOption.baseMs : undefined;
        const reconnectFactor = reconnectBackoffOption && typeof reconnectBackoffOption === 'object' ? reconnectBackoffOption.factor : undefined;
        const reconnectMaxMs = reconnectBackoffOption && typeof reconnectBackoffOption === 'object' ? reconnectBackoffOption.maxMs : undefined;
        const reconnectBackoff = {
            ...(reconnectBaseMs !== undefined ? { baseMs: reconnectBaseMs } : {}),
            ...(reconnectFactor !== undefined ? { factor: reconnectFactor } : {}),
            ...(reconnectMaxMs !== undefined ? { maxMs: reconnectMaxMs } : {})
        };
        if (reconnectEnabledOption !== undefined && typeof reconnectEnabledOption !== 'boolean') {
            throw new errors_js_1.ConfigError('bad-client-options', `reconnect.enabled must be a boolean, got ${typeof reconnectEnabledOption}`);
        }
        this.reconnectEnabled = reconnectEnabledOption ?? true;
        this.certRootPublicKey =
            certRootPublicKeyOption instanceof Uint8Array ? Buffer.from(certRootPublicKeyOption) : certRootPublicKeyOption;
        this.certRootSerial = certRootSerialOption;
        this.certNowSeconds = certNowSecondsOption;
        this.pairingCodeTimeoutMs = (0, pairing_code_js_1.sanitizePairingCodeTimeoutMs)(pairingCodeTimeoutMsOption);
        this.qrTimeoutMs = sanitizePositiveMs(qrTimeoutMsOption);
        this.pairingCodeManager = new pairing_code_js_1.PairingCodeManager({
            port: {
                query: (node, timeoutMs) => this.query(node, timeoutMs),
                sendNode: (node) => this.sendNode(node)
            },
            host: {
                getCreds: () => (this.currentCreds ? (0, creds_js_1.snapshotCredentials)(this.currentCreds) : undefined),
                setCreds: (creds) => {
                    this.currentCreds = creds ? (0, creds_js_1.snapshotCredentials)(creds) : undefined;
                },
                saveCreds: async (creds) => {
                    await this.credsStore.save((0, creds_js_1.snapshotCredentials)(creds));
                },
                // Registered means the machine reached `registered`, or
                // loaded credentials already carry an acknowledged `me`.
                // A `me` carrying provisional pairing-code markers is a
                // placeholder the server never acknowledged (HB-611) and
                // never counts, however it got here.
                isRegistered: () => this.machine.state === 'registered' ||
                    (this.currentCreds !== undefined && this.currentCreds.me !== undefined && !(0, pairing_code_js_1.hasProvisionalPairingMarkers)(this.currentCreds))
            },
            timeoutMs: this.pairingCodeTimeoutMs,
            // One credential-store budget for the pairing path
            // (HB-685 P3): the manager's save race shares the
            // connect path's store timeout.
            saveTimeoutMs: this.credsLoadTimeoutMs
        });
        // The companion handler lives on the stanza route: notifications
        // carrying a link_code_companion_reg node (and bare such nodes)
        // feed it; every other stanza passes through untouched.
        this.onNode('notification', (node) => {
            this.pairingCodeManager.handleLinkCodeNotification(node);
            // HB-904: the server reports a low pre-key count mid-connection
            // on this same route. NotificationsService is never constructed
            // in-tree, so its onPreKeyCountLow callback has no consumer —
            // read the count with the shared helper here and top the pool
            // up directly. The pass is deduplicated with onRegistered's
            // (ensurePreKeyUpload) and only runs while the session is open;
            // a notification arriving before the session opens cannot
            // upload anything yet, and onRegistered covers that window.
            if (this.isOpen && (0, notifications_js_1.lowPreKeyCountFromNotification)(node, (0, iq_js_1.attrOf)(node, 'from') ?? '') !== undefined) {
                void this.ensurePreKeyUpload().catch(() => {
                    // ensurePreKeyUpload reports failures on the
                    // 'prekeys.upload' event and never throws by design;
                    // this catch is the no-orphan guarantee should that
                    // contract ever break.
                });
            }
        });
        this.onNode('link_code_companion_reg', (node) => {
            this.pairingCodeManager.handleLinkCodeNotification(node);
        });
        // HB-1026: the server session stanzas. Without these the
        // pair-device iq went unanswered (no QR ever issued), a
        // failure/stream:error refusal was swallowed, and the
        // server closed the idle session on its own timer.
        this.onNode('iq', (node) => {
            this.handleServerIq(node);
        });
        this.onNode('success', (node) => {
            this.handleServerSuccess(node);
        });
        this.onNode('failure', (node) => {
            this.handleServerFailure(node);
        });
        this.onNode('stream:error', (node) => {
            this.handleStreamError(node);
        });
        // HB-1035: the server announces the offline backlog with an
        // ib/offline_preview stanza and waits for an ib/offline_batch
        // request before draining it; unanswered, the session sits in
        // the offline-drain state and the server drops it on its idle
        // timer (~55 s registered, field capture 2026-12-11).
        this.onNode('ib', (node) => {
            this.handleIb(node);
        });
        this.reconnectTimer = new transport_js_1.ReconnectTimer(reconnectBackoff, () => {
            void this.runConnect(true).catch(() => {
                // Timer-driven attempts report through events; nothing may
                // escape the timer callback as an unhandled rejection.
            });
        });
    }
    get session() {
        return this;
    }
    // ---- SessionPort -------------------------------------------------------
    state() {
        return this.machine.state;
    }
    creds() {
        return this.currentCreds ? (0, creds_js_1.snapshotCredentials)(this.currentCreds) : undefined;
    }
    sendNode(node) {
        if (!this.isOpen || !this.cipher || !this.transport) {
            throw new errors_js_1.SessionError('not-open', `cannot send a stanza while the session is ${this.machine.state}`);
        }
        if (this.sendPoisoned) {
            throw new errors_js_1.SessionError('session-poisoned', 'the send stream desynchronized after a failed send; the session is being re-established');
        }
        const transport = this.transport;
        const bytes = (0, index_js_1.encodeNode)(node);
        try {
            transport.send((0, noise_js_1.frameMessage)(this.cipher.encrypt(bytes)));
        }
        catch (err) {
            // HB-891: the frame was encrypted — its nonce is spent —
            // but the handoff threw, so the peer never receives it
            // and its receive counter rejects every later frame on
            // this cipher. Poison the session so the close path
            // re-handshakes instead of letting later sends appear
            // to succeed into a dead stream.
            this.poisonAfterFailedSend(transport);
            // HB-895 add. 4: a host transport's raw throw leaves
            // here as a structured SessionError, like the handshake
            // send path (add. 2) — never the raw host error.
            if (err instanceof errors_js_1.KernelError) {
                throw err;
            }
            throw new errors_js_1.SessionError('send-failed', err instanceof Error ? err.message : String(err));
        }
    }
    async sendNodeTracked(node) {
        if (!this.isOpen || !this.cipher || !this.transport) {
            throw new errors_js_1.SessionError('not-open', `cannot send a stanza while the session is ${this.machine.state}`);
        }
        if (this.sendPoisoned) {
            throw new errors_js_1.SessionError('session-poisoned', 'the send stream desynchronized after a failed send; the session is being re-established');
        }
        // The send is registered until its write settles: a transport
        // close (or end()) rejects it with 'session/transport-closed'
        // instead of letting the caller believe a dead socket took the
        // frame (HB-526). The registration happens synchronously with
        // this call, so a close racing the call still settles it —
        // even though the dispatch itself is serialized (HB-891
        // below). Settling removes the registration, so the set only
        // ever holds genuinely in-flight writes.
        let resolveSend = () => { };
        let rejectSend = () => { };
        const promise = new Promise((resolve, reject) => {
            resolveSend = resolve;
            rejectSend = reject;
        });
        let signalSettled = () => { };
        const settledSignal = new Promise((resolve) => {
            signalSettled = resolve;
        });
        let settled = false;
        const settle = () => {
            if (settled) {
                return false;
            }
            settled = true;
            this.pendingSends.delete(rejectPending);
            signalSettled();
            return true;
        };
        const rejectPending = (error) => {
            if (settle()) {
                rejectSend(error);
            }
        };
        this.pendingSends.add(rejectPending);
        const controls = {
            isSettled: () => settled,
            settledSignal,
            resolve: () => {
                if (settle()) {
                    resolveSend();
                }
            },
            reject: (error) => {
                if (settle()) {
                    rejectSend(error);
                }
            }
        };
        // HB-891: encryption and handoff are serialized through one
        // chain — a frame is encrypted only once the previous frame's
        // tracked write has settled. The Noise send counter is
        // sequential and the nonce is never transmitted, so encrypting
        // ahead of a handoff that then hangs or is lost spends a nonce
        // the peer never sees: the next delivered frame fails AEAD at
        // the peer, which drops the session, while this client would
        // have reported that next send as a success.
        const run = this.trackedSendChain.then(() => this.dispatchTrackedSend(node, controls).catch((err) => {
            // A dispatch that throws outside its guarded paths
            // (encoding, encryption) still settles the send —
            // the caller must never hang on a leaked dispatch.
            controls.reject(err instanceof errors_js_1.KernelError ? err : new errors_js_1.SessionError('send-failed', err instanceof Error ? err.message : 'the tracked send failed'));
        }));
        this.trackedSendChain = run.then(() => undefined, () => undefined);
        return promise;
    }
    async dispatchTrackedSend(node, controls) {
        if (controls.isSettled()) {
            // The close path (or end()) settled this send while it
            // waited for its dispatch turn: it must never be
            // encrypted or handed off now.
            return;
        }
        if (!this.isOpen || !this.cipher || !this.transport) {
            controls.reject(new errors_js_1.SessionError('not-open', `cannot send a stanza while the session is ${this.machine.state}`));
            return;
        }
        if (this.sendPoisoned) {
            controls.reject(new errors_js_1.SessionError('session-poisoned', 'the send stream desynchronized after a failed send; the session is being re-established'));
            return;
        }
        const transport = this.transport;
        // HB-891 add. 2: the encrypt + frame prelude runs INSIDE a
        // guard — frameMessage throws 'session/frame-too-large'
        // AFTER encrypt() consumed a Noise nonce, and the throw
        // used to escape to sendNodeTracked's catch, which settled
        // the send WITHOUT poisoning: the next frame went out under
        // the following nonce and failed AEAD at the peer while
        // this client reported success. Settle with the real error
        // first, then poison like every post-encryption failure.
        let bytes;
        let encrypted = false;
        try {
            const encoded = (0, index_js_1.encodeNode)(node);
            const cipherText = this.cipher.encrypt(encoded);
            encrypted = true;
            bytes = (0, noise_js_1.frameMessage)(cipherText);
        }
        catch (err) {
            controls.reject(err instanceof errors_js_1.KernelError ? err : new errors_js_1.SessionError('send-failed', err instanceof Error ? err.message : 'the tracked send failed'));
            if (encrypted) {
                this.poisonAfterFailedSend(transport);
            }
            return;
        }
        if (typeof transport.sendTracked !== 'function') {
            // Documented degradation: a transport without a tracked send
            // can only hand the frame to the socket synchronously, so
            // the promise resolves at handoff — exactly sendNode's
            // semantics — instead of pretending a confirmation exists.
            try {
                transport.send(bytes);
            }
            catch (err) {
                // Settle with the real failure BEFORE poisoning:
                // the poison closes the transport, and a transport
                // whose close event lands synchronously would
                // otherwise settle this send as 'transport-closed'
                // and mask the actual send failure (HB-891).
                controls.reject(err instanceof errors_js_1.KernelError ? err : new errors_js_1.SessionError('send-failed', err instanceof Error ? err.message : 'the tracked send failed'));
                this.poisonAfterFailedSend(transport);
                return;
            }
            controls.resolve();
            return;
        }
        let tracked;
        try {
            tracked = transport.sendTracked(bytes);
        }
        catch (err) {
            // A transport that throws synchronously instead of
            // rejecting still settles the send here (HB-526) —
            // with the real failure, before the poison's close
            // can settle it as 'transport-closed' (HB-891).
            controls.reject(err instanceof errors_js_1.KernelError ? err : new errors_js_1.SessionError('send-failed', err instanceof Error ? err.message : 'the tracked send failed'));
            this.poisonAfterFailedSend(transport);
            return;
        }
        if (!tracked || typeof tracked.then !== 'function') {
            // A transport that answers with a non-promise has not
            // confirmed anything: settle the send with a structured
            // error instead of crashing on the missing .then and
            // leaking the pending-send entry (HB-526).
            controls.reject(new errors_js_1.SessionError('send-failed', 'the tracked send did not return a promise'));
            this.poisonAfterFailedSend(transport);
            return;
        }
        // Settle with the write itself — or with the external
        // settlement (close path / end()), whichever lands first:
        // a write that never settles on a dead transport must not
        // park the serialization chain past the reconnect.
        //
        // The write is also raced against a per-dispatch deadline
        // (HB-891 addendum 1): the settledSignal only fires on
        // close/end, so a transport whose sendTracked promise never
        // settles AND never closes parked the chain — and every
        // tracked send queued behind it, in every chat — for the
        // life of the process. On expiry the send fails with
        // 'session/send-timeout' and the session is poisoned like
        // any failed handoff (the frame was encrypted above, so
        // its Noise nonce is spent and no later frame on this
        // cipher can be trusted to arrive in order); the poison's
        // failure close runs the re-handshake recovery and the
        // chain advances to the next send. The timer is local to
        // this dispatch and always cleared when the race settles.
        let trackedFailed = false;
        let trackedError;
        let timedOut = false;
        let timeoutTimer;
        const timeoutSignal = new Promise((resolve) => {
            timeoutTimer = setTimeout(() => {
                timedOut = true;
                resolve();
            }, this.sendTimeoutMs);
        });
        try {
            await Promise.race([
                tracked.then(() => undefined, (err) => {
                    trackedFailed = true;
                    trackedError = err;
                }),
                controls.settledSignal,
                timeoutSignal
            ]);
        }
        finally {
            if (timeoutTimer !== undefined) {
                clearTimeout(timeoutTimer);
            }
        }
        if (controls.isSettled()) {
            // Settled from outside while the write was in flight:
            // the caller already has its answer.
            return;
        }
        if (timedOut) {
            controls.reject(new errors_js_1.SessionError('send-timeout', `the tracked send did not settle within ${this.sendTimeoutMs}ms`, {
                timeoutMs: this.sendTimeoutMs
            }));
            this.poisonAfterFailedSend(transport);
            return;
        }
        if (trackedFailed) {
            controls.reject(trackedError instanceof errors_js_1.KernelError ? trackedError : new errors_js_1.SessionError('send-failed', trackedError instanceof Error ? trackedError.message : 'the tracked send failed'));
            this.poisonAfterFailedSend(transport);
            return;
        }
        controls.resolve();
    }
    /**
     * Failure-close a transport without letting a broken host close()
     * cancel the recovery (HB-895 add. 6): a close() that throws
     * synchronously, returns a non-promise, or rejects will never
     * deliver the close event the recovery hangs off, so the close
     * path is driven synthetically instead. The identity guard in
     * onTransportClosed makes a real close arriving afterwards (or
     * one that already ran during close()) a ghost, so recovery runs
     * exactly once either way.
     */
    closeTransportQuietly(transport) {
        let result;
        try {
            result = transport.close();
        }
        catch {
            this.onTransportClosed(transport, { unexpected: true });
            return;
        }
        if (result === null || (typeof result !== 'object' && typeof result !== 'function') || typeof result.then !== 'function') {
            this.onTransportClosed(transport, { unexpected: true });
            return;
        }
        void Promise.resolve(result).catch(() => {
            this.onTransportClosed(transport, { unexpected: true });
        });
    }
    /**
     * HB-891: a handoff that failed after its frame was encrypted
     * leaves the Noise send counter ahead of the peer's receive
     * counter — the session is desynchronized and no later frame on
     * this cipher can ever decrypt at the peer. Mark the session
     * poisoned (further sends refuse) and close the transport as a
     * failure close so the close path runs the re-handshake recovery
     * instead of treating the drop as clean. A failure reported for
     * a transport that is no longer current (its close path already
     * ran, or a fresh attempt replaced it) poisons nothing.
     */
    poisonAfterFailedSend(transport) {
        if (this.transport !== transport) {
            return;
        }
        this.sendPoisoned = true;
        if (!this.isOpen) {
            return;
        }
        this.failureClose = true;
        this.closeTransportQuietly(transport);
    }
    query(node, timeoutMs = DEFAULT_QUERY_TIMEOUT_MS) {
        if (!this.isOpen || !this.cipher || !this.transport) {
            return Promise.reject(new errors_js_1.SessionError('not-open', `cannot query while the session is ${this.machine.state}`));
        }
        if (!node || typeof node !== 'object') {
            return Promise.reject(new errors_js_1.SessionError('bad-query-node', 'query requires a binary node object'));
        }
        // HB-937: validate the attribute bag BEFORE the spread
        // below rebuilds it. Spreading a non-record attrs (string,
        // array, Map, number) produces a fresh plain object, which
        // silently defeated the encoder's own plain-record guard
        // (codec/invalid-attrs) and sent a mangled frame — the
        // caller's to/type/xmlns vanished or turned into index
        // pairs. The check mirrors the encoder's exactly, with the
        // encoder's error, before any frame is built.
        if (node.attrs !== undefined && node.attrs !== null) {
            const proto = typeof node.attrs === 'object' ? Object.getPrototypeOf(node.attrs) : undefined;
            if (proto !== Object.prototype && proto !== null) {
                return Promise.reject(new errors_js_1.CodecError('invalid-attrs', `node "${node.tag}" attributes must be a plain string record`, {
                    received: Array.isArray(node.attrs) ? 'array' : typeof node.attrs
                }));
            }
        }
        const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(MAX_QUERY_TIMEOUT_MS, Math.round(timeoutMs)) : DEFAULT_QUERY_TIMEOUT_MS;
        // An empty-string id can never be matched on the way back in
        // (routeNode only routes non-empty ids), so it counts as no id
        // at all and a generated one takes its place — registering the
        // empty id would strand the query until its timeout. A
        // whitespace-only id is the same non-identity (HB-1018
        // add. 12): no real response echoes it as an id, so it also
        // counts as no id rather than being sent and stranded.
        const suppliedId = node.attrs?.id;
        // Generated ids are unguessable (HB-650): a sequential id
        // would let any stanza injector forge a response for a query
        // it never saw. The duplicate gate below still applies to the
        // generated value, and routeNode binds the response to the
        // registered to/xmlns/type on top of the id.
        const id = typeof suppliedId === 'string' && suppliedId.trim().length > 0 ? suppliedId : `v3q-${(0, node_crypto_1.randomBytes)(9).toString('hex')}`;
        if (this.pendingIds.has(id)) {
            return Promise.reject(new errors_js_1.SessionError('duplicate-query-id', `a query with id "${id}" is already pending`, { id }));
        }
        const outgoing = { ...node, attrs: { ...(node.attrs ?? {}), id } };
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.dropPending(id);
                reject(new errors_js_1.SessionError('query-timeout', `query "${id}" received no response within ${timeout}ms`, { id, timeoutMs: timeout }));
            }, timeout);
            // HB-1018 add. 12: a whitespace-only to/xmlns/type binds
            // against a value no real response carries, stranding the
            // query until timeout (or, for type, silently weakening
            // the binding). Like the empty string, it counts as
            // absent in the binding; the outgoing stanza itself is
            // the caller's and goes out unchanged.
            const to = node.attrs?.to;
            const xmlns = node.attrs?.xmlns;
            const queryType = node.attrs?.type;
            this.pending.set(id, {
                resolve,
                reject,
                timer,
                ...(typeof to === 'string' && to.trim().length > 0 ? { to } : {}),
                ...(typeof xmlns === 'string' && xmlns.trim().length > 0 ? { xmlns } : {}),
                ...(typeof queryType === 'string' && queryType.trim().length > 0 ? { queryType } : {})
            });
            this.pendingIds.add(id);
            try {
                this.sendNode(outgoing);
            }
            catch (err) {
                this.dropPending(id);
                clearTimeout(timer);
                reject(err instanceof errors_js_1.KernelError ? err : new errors_js_1.SessionError('send-failed', err instanceof Error ? err.message : 'query send failed'));
            }
        });
    }
    onNode(tag, handler) {
        // HB-989 add. 1: registration after end/dispose, or with a
        // non-string tag / non-function handler, is a dead
        // registration accepted silently — refuse it structured,
        // mirroring the bus and transport boundaries.
        if (this.ended) {
            throw new errors_js_1.SessionError('client-closed', 'cannot subscribe on a closed client', { reason: 'disposed' });
        }
        // HB-1018 addendum 7: a whitespace tag names no stanza either.
        if (typeof tag !== 'string' || tag.trim().length === 0 || /[\s\u0000-\u001f\u007f]/.test(tag) || typeof handler !== 'function') {
            throw new errors_js_1.SessionError('bad-node-handler', 'onNode requires a non-empty string tag and a handler function');
        }
        let set = this.nodeHandlers.get(tag);
        if (!set) {
            set = new Set();
            this.nodeHandlers.set(tag, set);
        }
        set.add(handler);
        return () => {
            set.delete(handler);
            if (set.size === 0 && this.nodeHandlers.get(tag) === set) {
                this.nodeHandlers.delete(tag);
            }
        };
    }
    // ---- lifecycle ---------------------------------------------------------
    connect() {
        return this.runConnect(false);
    }
    prewarm() {
        if (this.ended) {
            return Promise.reject(new errors_js_1.SessionError('client-closed', 'the client has been closed'));
        }
        if (this.isOpen) {
            return Promise.resolve();
        }
        const active = this.prewarmJob;
        if (active) {
            if (active.phase === 'running') {
                return active.promise;
            }
            // Budget rule: a new job replaces one that has not started
            // yet — the replaced job is cancelled observably, never
            // stacked behind or merged silently into the new one.
            this.cancelScheduledPrewarm('replaced');
        }
        let settle = () => {
            // Replaced synchronously by the promise executor below.
        };
        const promise = new Promise((resolve) => {
            settle = resolve;
        });
        const job = { phase: 'scheduled', promise, settle, timer: undefined };
        this.prewarmJob = job;
        this.events.emit('prewarm', { status: 'scheduled' });
        job.timer = setTimeout(() => {
            this.startPrewarmJob(job);
        }, this.prewarmDelayMs);
        job.timer.unref?.();
        return promise;
    }
    /** Start a scheduled warm-up job: run one ordinary connect attempt and settle the job with its outcome. */
    startPrewarmJob(job) {
        if (this.prewarmJob !== job || job.phase !== 'scheduled') {
            return;
        }
        job.phase = 'running';
        job.timer = undefined;
        this.events.emit('prewarm', { status: 'started' });
        // The attempt is the client's ordinary connect path — same
        // transport build, handshake, pairing transitions and attempt
        // budget — so warming can never open a side channel around
        // connect() semantics or the pairing attempt budget.
        const attempt = this.runConnect(false);
        attempt.then(() => {
            this.settlePrewarmJob(job, { status: 'ready' });
        }, (err) => {
            this.settlePrewarmJob(job, {
                status: 'failed',
                code: err instanceof errors_js_1.KernelError ? err.code : 'unknown'
            });
        });
    }
    settlePrewarmJob(job, outcome) {
        if (this.prewarmJob === job) {
            this.prewarmJob = undefined;
        }
        this.events.emit('prewarm', outcome);
        job.settle();
    }
    /**
     * Cancel a not-yet-started warm-up job: its timer is cleared, the
     * cancellation is announced on the 'prewarm' event, and the job
     * promise resolves so no waiter is left hanging. A running job is
     * not cancelled here — its attempt belongs to connect() semantics
     * and settles through startPrewarmJob's handlers (end() tears the
     * underlying transport down, which settles the attempt).
     */
    cancelScheduledPrewarm(reason) {
        const job = this.prewarmJob;
        if (!job || job.phase !== 'scheduled') {
            return;
        }
        this.prewarmJob = undefined;
        if (job.timer !== undefined) {
            clearTimeout(job.timer);
            job.timer = undefined;
        }
        this.events.emit('prewarm', { status: 'cancelled', reason });
        job.settle();
    }
    async end() {
        // HB-886: a concurrent second call shares the in-flight
        // teardown instead of resolving immediately — the first
        // call's async steps (the pairing rollback save, the bounded
        // transport close) must have completed before ANY caller's
        // end() resolves, or a late rollback save can land after a
        // successor client has taken over the shared store. The
        // connectInFlight dedupe pattern, applied to teardown.
        if (this.endInFlight) {
            return this.endInFlight;
        }
        if (this.ended) {
            return;
        }
        const teardown = this.performEnd();
        this.endInFlight = teardown;
        try {
            await teardown;
        }
        finally {
            if (this.endInFlight === teardown) {
                this.endInFlight = undefined;
            }
        }
    }
    async performEnd() {
        this.ended = true;
        // HB-734: parked pre-handshake frames are released at end(),
        // not retained on a client the host may hold indefinitely.
        this.earlyFrames = [];
        this.earlyFramesBytes = 0;
        // HB-726: no reassembler timer may outlive the client — a
        // deadline armed on a partial frame would otherwise fire
        // during/after shutdown and close a transport that is
        // already gone (or, on a later reuse, a live one).
        this.reassembler.dispose();
        // Settle the session's outstanding queries FIRST (HB-731 /
        // HB-677 add. 2): a pairing-code request in flight is parked
        // on one of these queries, and the manager dispose below now
        // awaits that request's rollback — rejecting the queries here
        // is what lets the rollback run (and land) before end()
        // returns, instead of after it.
        this.rejectFrameWaiter(new errors_js_1.SessionError('client-closed', 'the client was closed during the handshake'));
        this.rejectAllPending(new errors_js_1.SessionError('client-closed', 'the client was closed with queries still pending'));
        // A still-pending pairing-code request is cancelled with
        // snapshot rollback as part of shutdown (recorded semantics:
        // rollback on expiry, cancel, and end).
        await this.pairingCodeManager.dispose();
        // HB-944 / HB-948 add. 2: the manager dispose above joins
        // the manager's own saves, but THIS client's saves (the
        // finishPairing completion save, the doConnect recovery
        // persist, a repair save) are a separate chain — a save
        // still parked, or one that already lost its timeout race,
        // would land after end() returns and overwrite a successor
        // client's credentials in the shared store. Await the
        // underlying saves to quiescence before returning.
        // `ended` is already set, so a late settlement cannot
        // spawn a fresh repair save while this loop runs. The
        // wait is bounded by the same store budget the saves
        // themselves race (credsLoadTimeoutMs): a store that
        // never answers must not park end() forever (HB-827
        // add. 1 — end() returns while a save is still held,
        // and that save's own post-save guard keeps it from
        // emitting or promoting after close).
        if (this.credsSavesInFlight.size > 0) {
            let boundTimer;
            const bound = new Promise((resolve) => {
                boundTimer = setTimeout(resolve, this.credsLoadTimeoutMs);
                boundTimer.unref?.();
            });
            const quiescence = (async () => {
                while (this.credsSavesInFlight.size > 0) {
                    await Promise.allSettled([...this.credsSavesInFlight]);
                }
            })();
            try {
                // Whichever side loses keeps the race's handlers:
                // the quiescence loop can only settle, never reject.
                await Promise.race([quiescence, bound]);
            }
            finally {
                if (boundTimer !== undefined) {
                    clearTimeout(boundTimer);
                }
            }
        }
        // HB-948 add. 3: join the pairing-window write chain too —
        // a healthy-but-slow window write used to land after end()
        // returned, so a successor on the shared store read a stale
        // budget and a burned attempt was refunded. Bounded by the
        // same store budget each write already races.
        {
            let boundTimer;
            const bound = new Promise((resolve) => {
                boundTimer = setTimeout(resolve, this.credsLoadTimeoutMs);
                boundTimer.unref?.();
            });
            try {
                await Promise.race([this.pairingWindowWriteChain, bound]);
            }
            finally {
                if (boundTimer !== undefined) {
                    clearTimeout(boundTimer);
                }
            }
        }
        // HB-989 add. 1: dispose leaves zero node handlers behind.
        this.nodeHandlers.clear();
        this.reconnectTimer.stop();
        this.cancelScheduledPrewarm('client-ended');
        this.stopSignedPreKeyRotation();
        this.stopKeepAlive();
        this.stopQrChain();
        this.rejectFrameWaiter(new errors_js_1.SessionError('client-closed', 'the client was closed during the handshake'));
        this.rejectAllPending(new errors_js_1.SessionError('client-closed', 'the client was closed with queries still pending'));
        this.rejectAllPendingSends(new errors_js_1.SessionError('transport-closed', 'the client was closed with tracked sends still pending'));
        this.isOpen = false;
        this.cipher = undefined;
        const transport = this.transport;
        this.detachTransport();
        if (transport) {
            // Bounded drain (spec pipa Bagian 4): closing the transport may
            // not outlive flushTimeoutMs; the timer is owned here and
            // always cleared on the way out.
            let flushTimer;
            const bound = new Promise((resolve) => {
                flushTimer = setTimeout(resolve, this.flushTimeoutMs);
            });
            try {
                await Promise.race([transport.close(), bound]);
            }
            catch {
                // A failing close during end() must not block the shutdown.
            }
            finally {
                if (flushTimer !== undefined) {
                    clearTimeout(flushTimer);
                }
            }
            if (typeof transport.dispose === 'function') {
                try {
                    transport.dispose();
                }
                catch {
                    // A failing dispose during end() must not block the shutdown (HB-797).
                }
            }
        }
        if (this.machine.state !== 'closed' && this.machine.can('close')) {
            this.transition('close');
        }
        this.events.emit('connection', { state: 'closed' });
        this.events.emit('close', { unexpected: false });
    }
    async dispose() {
        await this.end();
        this.events.dispose();
    }
    // ---- pairing port ------------------------------------------------------
    supplyChallenge(challenge) {
        // HB-1004 add. 5: snapshot the challenge before validation —
        // transition() emits synchronously, and a listener mutating
        // the caller's object used to change the emitted value after
        // it had been validated (pairingCode: '' in awaiting-scan).
        const kind = challenge && typeof challenge === 'object' ? challenge.kind : undefined;
        const value = challenge && typeof challenge === 'object' ? challenge.value : undefined;
        const expiresAt = challenge && typeof challenge === 'object' ? challenge.expiresAt : undefined;
        // HB-1018 addendum 7: a whitespace-only challenge value is no
        // challenge — it used to pass the length-only guard and only
        // fail on the state check (or emit a blank qr/code).
        if ((kind !== 'qr' && kind !== 'code') || typeof value !== 'string' || value.trim().length === 0 || /[\u0000-\u001f\u007f]/.test(value)) {
            throw new errors_js_1.SessionError('bad-challenge', 'a pairing challenge needs a kind (qr|code) and a non-empty value');
        }
        const expectedState = kind === 'qr' ? 'awaiting-scan' : 'awaiting-code';
        if (this.machine.state !== expectedState) {
            throw new errors_js_1.SessionError('bad-challenge-state', `a ${kind} challenge cannot be issued while pairing is ${this.machine.state}`, {
                state: this.machine.state,
                kind
            });
        }
        this.transition('challenge-reissued');
        if (kind === 'qr') {
            this.events.emit('qr', {
                value,
                ...(expiresAt !== undefined ? { expiresAt } : {})
            });
        }
        else {
            this.events.emit('pairingCode', { code: value });
        }
    }
    switchPairingChannel(mode) {
        if (mode !== 'scan' && mode !== 'code') {
            throw new errors_js_1.SessionError('bad-pairing-channel', `a pairing channel must be 'scan' or 'code', got ${String(mode)}`);
        }
        const state = this.machine.state;
        if (state !== 'awaiting-scan' && state !== 'awaiting-code') {
            throw new errors_js_1.SessionError('pairing-not-awaiting', `the pairing channel can only be switched while awaiting a challenge, not while pairing is ${state}`, {
                state
            });
        }
        const target = mode === 'code' ? 'awaiting-code' : 'awaiting-scan';
        if (state === target) {
            return;
        }
        // Spec Bagian 5: `begin` from an awaiting state switches the
        // channel in place — the attempt (and its budget window) carries
        // over; only the challenge channel changes.
        this.pairingMode = mode;
        this.transition('begin');
        // HB-1033: refs queued while the code channel was active must
        // start cycling as soon as the scan channel opens — nothing
        // else re-triggers the chain until the next pair-device.
        // Switching to code pauses the chain but keeps its refs, so
        // switching back resumes instead of losing the queue.
        if (mode === 'scan') {
            this.maybeStartQrChain();
        }
        else {
            this.pauseQrChain();
        }
    }
    async completePairing(rawCreds) {
        if (this.ended) {
            // HB-944 add. 1: a completion STARTED after end() began
            // (the machine is still in an awaiting state while
            // performEnd parks on the transport close) used to run
            // its save into the shared store and only then refuse
            // with client-closed — the post-save guard never undid
            // the write. Refuse up front, mirroring
            // requestPairingCode's closed-client guard (HB-731
            // add. 1): a closed client issues no store writes.
            throw new errors_js_1.SessionError('client-closed', 'the client has been closed');
        }
        const state = this.machine.state;
        if (state !== 'awaiting-scan' && state !== 'awaiting-code' && state !== 'validating') {
            throw new errors_js_1.SessionError('pairing-not-awaiting', `pairing cannot complete while pairing is ${state}`, { state });
        }
        if (this.pairingCompletionInFlight) {
            // A concurrent completion would transition and save a second
            // time under the first call: both writes land, the 'creds'
            // event fires twice, and the loser then crashes into an
            // illegal transition from registered — while its credentials
            // are the ones that survive in the store. Refuse it up front
            // so exactly one completion owns the validating window. A
            // retry after a failed save is unaffected: the flag clears
            // when the in-flight call settles.
            throw new errors_js_1.SessionError('pairing-in-progress', 'a pairing completion is already in flight', { state });
        }
        this.pairingCompletionInFlight = true;
        try {
            await this.finishPairing(rawCreds, state);
        }
        finally {
            this.pairingCompletionInFlight = false;
        }
    }
    async finishPairing(rawCreds, state) {
        // HB-1004 add. 5: normalize BEFORE announcing the transition
        // — a pairingState listener mutating rawCreds used to change
        // the credentials that were then registered and saved.
        const normalized = (0, creds_js_1.normalizeCredentials)(rawCreds);
        if (state === 'awaiting-scan') {
            this.transition('scan-completed');
        }
        else if (state === 'awaiting-code') {
            this.transition('code-accepted');
        }
        this.currentCreds = normalized;
        // HB-820: the credentials the server just issued may carry
        // a DIFFERENT identity than the set loaded at connect time
        // (a host that rebuilds its raw creds per pairing attempt
        // does exactly that). The owned provider was seeded from
        // the loaded set, and a plain seed only fills empty slots —
        // so without a re-seed here the provider would keep
        // publishing bundles signed by the load-time identity while
        // the handshake advertises the new one. The re-seed is a
        // no-op when the identity already matches.
        if (this.ownedSignalProvider) {
            await this.ownedSignalProvider.reseedIdentity(signalSeedOf(normalized));
        }
        // The pending pairing-code state ends BEFORE the save starts
        // (HB-750 add. 2): its expiry timer must never fire mid-save
        // and roll the just-issued credentials back to the pre-request
        // snapshot while this completion is still in flight. A failed
        // save keeps the retry path below — the machine stays in
        // validating and completePairing may be called again.
        this.pairingCodeManager.markPairingCompleted();
        try {
            // Snapshot through the store boundary: the store contract is
            // atomic persistence; the 'creds' event below may only fire
            // after this resolves (spec pairing Bagian 8). The save is
            // bounded by the same budget as every other credential-store
            // path (HB-685 add.1): a store that never settles must fail
            // this completion instead of parking it forever.
            await this.saveCredsBounded(normalized);
            this.unpersistedRegistration = false;
        }
        catch (err) {
            // Write failed after the server accepted: keep the working
            // snapshot in memory, stay in validating, and let the caller
            // retry completePairing — success is never announced early.
            // The credentials are marked unpersisted (HB-750 addendum):
            // if the transport drops before the retry, the reconnect
            // path must persist them before it may promote the session
            // to registered, or the identity would live only in memory.
            this.currentCreds = normalized;
            this.unpersistedRegistration = true;
            throw new errors_js_1.SessionError('creds-save-failed', `credentials could not be persisted: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (this.currentCreds !== normalized) {
            // A rollback (cancel/expiry on a still-live pending, or a
            // shutdown restore) replaced the credentials while the save
            // was in flight: the saved set is no longer the live one,
            // so announcing it would contradict creds() and the store.
            throw new errors_js_1.SessionError('pairing-cancelled', 'the pairing credentials were rolled back while the completion save was in flight', {
                state: this.machine.state
            });
        }
        if (this.ended || this.machine.state === 'closed' || this.machine.state === 'failed') {
            // end() (or another lifecycle step) moved the machine while
            // the store write was in flight: the credentials are saved,
            // but announcing them or registering on a closed client
            // would resurrect a session the host already shut down.
            throw new errors_js_1.SessionError('client-closed', 'the client was closed while pairing completed', { state: this.machine.state });
        }
        if (this.machine.state === 'registered') {
            // A transport drop mid-save already promoted the session
            // through the reconnect handshake (HB-750): the client was
            // never closed, so the completion stands — announce the
            // credentials and end the pending pairing instead of
            // throwing a misleading client-closed and leaving the
            // pending expiry to roll registered credentials back.
            this.events.emit('creds', { creds: publicCredsView(normalized) });
            this.pairingCodeManager.markPairingCompleted();
            this.onRegistered();
            return;
        }
        if (this.machine.state !== 'validating') {
            // The transport dropped mid-save and the reconnect is still
            // in flight (recovering/connecting/handshake): the saved
            // credentials stand and the pending pairing is over; the
            // reconnect's post-handshake path performs the promotion
            // to registered (and onRegistered) when it lands.
            this.events.emit('creds', { creds: publicCredsView(normalized) });
            this.pairingCodeManager.markPairingCompleted();
            return;
        }
        this.events.emit('creds', { creds: publicCredsView(normalized) });
        // A pending pairing-code request ends here, on the pair-success
        // path — without rollback: the credentials just saved are the
        // registered ones (the companion handler itself never registers).
        this.pairingCodeManager.markPairingCompleted();
        this.transition('validation-ok');
        this.onRegistered();
    }
    requestPairingCode(phoneNumber, customCode) {
        // HB-731 add. 1: a request started AFTER end() was never
        // refused — the manager staged provisional credentials, the
        // query failed not-open, and the rollback then wrote the
        // pre-request snapshot into the shared store, overwriting
        // a successor client's registered credentials. Refuse a
        // closed client up front, mirroring query()/prewarm().
        if (this.ended) {
            return Promise.reject(new errors_js_1.SessionError('client-closed', 'the client has been closed'));
        }
        return this.pairingCodeManager.requestPairingCode(phoneNumber, customCode);
    }
    cancelPairingCode() {
        if (this.ended) {
            return Promise.reject(new errors_js_1.SessionError('client-closed', 'the client has been closed'));
        }
        return this.pairingCodeManager.cancelPairingCode();
    }
    resetPairing() {
        if (this.machine.state !== 'failed') {
            throw new errors_js_1.SessionError('pairing-not-failed', `pairing can only be reset from failed, not from ${this.machine.state}`, {
                state: this.machine.state
            });
        }
        this.transition('reset');
        // The memoized version resolution must not survive a pairing
        // reset (HB-721): the next connect re-resolves, so a version
        // fetched for the failed attempt cannot stay stale for the
        // fresh window.
        this.versionResolution = undefined;
        // The timer may have been stopped on exhaustion; a reset must
        // re-arm it or the next window could never schedule a retry.
        this.reconnectTimer.reset();
    }
    // ---- pre-key replenishment (HB-528) -------------------------------------
    async rotateSignedPreKey() {
        await this.runPreKeyPass(async () => {
            try {
                const bundle = await this.boundPreKeyCall(() => this.signal.ownPreKeyBundle({ oneTimeCount: 0, rotateSignedPreKey: true }), 'ownPreKeyBundle');
                // HB-895 add. 5: a malformed resolved bundle fails the
                // pass with the structured code on the event channel,
                // not as a raw TypeError degraded to 'unknown'.
                assertOwnPreKeyBundleShape(bundle);
                if (this.isOpen) {
                    await this.boundPreKeyUpload(this.uploadPreKeyBundle(bundle));
                    this.unpublishedSignedRotation = false;
                    this.events.emit('prekeys.upload', { status: 'uploaded', uploaded: bundle.preKeys.length });
                }
                else {
                    // The rotation already committed locally — the
                    // provider minted and stored the new signed pre-key
                    // before this branch — but with the transport down
                    // it cannot be published (HB-705). Stay honest:
                    // report the failure on the event channel and mark
                    // the rotation unpublished, so the next
                    // replenishment pass uploads it instead of taking
                    // the 'sufficient' early return past it.
                    this.unpublishedSignedRotation = true;
                    this.events.emit('prekeys.upload', { status: 'failed', code: 'session/not-open' });
                }
            }
            catch (err) {
                // Rotation is maintenance, not a caller-critical operation:
                // failures surface on the event channel and never throw,
                // whether the caller is the rotation timer or the host.
                this.events.emit('prekeys.upload', { status: 'failed', code: err instanceof errors_js_1.KernelError ? err.code : 'unknown' });
            }
        });
    }
    /**
     * Run one mint-then-upload pre-key pass holding the shared pass
     * chain, so a rotation and a replenishment (or two rotations) can
     * never interleave mint and upload out of order.
     */
    runPreKeyPass(pass) {
        const run = this.preKeyPassChain.then(() => pass());
        this.preKeyPassChain = run.then(() => undefined, () => undefined);
        return run;
    }
    /**
     * Race one signal-provider call on the pre-key path against
     * the connect budget (HB-846): the handshake already bounds
     * its bundle call (HB-767), but the upload/rotation path used
     * to await the provider bare — an injected provider that
     * never settles parked the shared pass chain forever, so no
     * replenishment and no rotation could ever run again (not
     * even after end()). The bound fails the pass with a
     * structured error; the failure surfaces on the
     * 'prekeys.upload' event like every other pass failure. The
     * call is passed as a thunk and invoked through hostCall
     * (HB-895 add. 1): evaluated as a bare argument, a provider
     * whose method throws SYNCHRONOUSLY escaped the race and the
     * pass reported the failure with code 'unknown' instead of a
     * structured code.
     */
    async boundPreKeyCall(call, operation) {
        return this.raceWithBound(this.hostCall(call, 'prekey-bundle-failed', `the signal provider call "${operation}" failed`), this.connectTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS, new errors_js_1.SessionError('prekey-call-timeout', `the signal provider did not answer "${operation}" within ${this.connectTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS}ms`, { operation }));
    }
    /** The upload half of a pre-key pass, bounded the same way (HB-846): its provider reads ride the same chain. */
    async boundPreKeyUpload(promise) {
        return this.raceWithBound(promise, this.connectTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS, new errors_js_1.SessionError('prekey-upload-timeout', `uploading the pre-key bundle did not settle within ${this.connectTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS}ms`));
    }
    /** Registered-state entry point: start the rotation timer and kick one deduplicated replenishment pass. */
    onRegistered() {
        this.stopQrChain();
        this.startSignedPreKeyRotation();
        // HB-1026: the post-login housekeeping the healthy wire flow
        // performs — unified-session telemetry, passive 'active',
        // presence 'available', then the key-bundle digest — all
        // fire-and-forget with the no-orphan catch: a failed
        // announcement must not fail registration, and the keepalive
        // holds the socket either way.
        void this.runRegisteredHousekeeping().catch(() => {
            // Best-effort housekeeping; nothing further to surface.
        });
        void this.ensurePreKeyUpload().catch(() => {
            // ensurePreKeyUpload reports failures on the
            // 'prekeys.upload' event and never throws by design; this
            // catch is the no-orphan guarantee should that contract
            // ever break.
        });
    }
    async runRegisteredHousekeeping() {
        // Launched in recorded order but not awaited step-by-step: a
        // server that never answers the passive iq must not park the
        // presence/digest steps behind its query timeout.
        this.sendUnifiedSession();
        const passive = this.query({
            tag: 'iq',
            attrs: { to: SERVER_JID, type: 'set', xmlns: 'passive' },
            content: [{ tag: 'active', attrs: {} }]
        }).catch(() => {
            // Best-effort announcement; the steps below still run.
        });
        this.sendPresenceAvailable();
        const digest = this.ended || !this.isOpen
            ? Promise.resolve()
            : this.digestKeyBundle().catch(() => {
                // A failed digest already triggered its upload
                // fallback inside digestKeyBundle; registration
                // stands either way.
            });
        await Promise.all([passive, digest]);
    }
    /**
     * HB-1026: unified-session telemetry stanza. The id is the
     * position inside the current week (server clock, +3 days),
     * matching the recorded wire flow.
     */
    sendUnifiedSession() {
        if (!this.isOpen || this.ended) {
            return;
        }
        const dayMs = 24 * 60 * 60 * 1000;
        const id = String(Math.floor((Date.now() + this.serverTimeOffsetMs + 3 * dayMs) % (7 * dayMs)));
        try {
            this.sendNode({
                tag: 'ib',
                attrs: {},
                content: [{ tag: 'unified_session', attrs: { id } }]
            });
        }
        catch {
            // Telemetry is best-effort; a failed send surfaces through
            // the send-poison close path, not here.
        }
    }
    /** HB-1026: announce presence 'available' with the account push name, when one is known. */
    sendPresenceAvailable() {
        const name = this.currentCreds?.me?.name;
        if (!this.isOpen || this.ended || typeof name !== 'string' || name.length === 0) {
            return;
        }
        try {
            this.sendNode({
                tag: 'presence',
                attrs: { name: name.replace(/@/g, ''), type: 'available' }
            });
        }
        catch {
            // Best-effort announcement, same contract as above.
        }
    }
    /**
     * HB-1026: validate the published key bundle against the server
     * digest. A reply without a digest child means the server holds
     * no usable bundle: upload a fresh one, then surface the
     * structured failure to the (catching) caller.
     */
    async digestKeyBundle() {
        const reply = await this.query({
            tag: 'iq',
            attrs: { to: SERVER_JID, type: 'get', xmlns: 'encrypt' },
            content: [{ tag: 'digest', attrs: {} }]
        });
        // HB-520 addendum 2: an iq error reply carrying a digest child
        // is still a refusal — trusting it skipped the upload fallback
        // exactly like a healthy digest would.
        try {
            (0, iq_js_1.requireIqResult)(reply, 'key-bundle-digest');
        }
        catch (err) {
            await this.ensurePreKeyUpload();
            throw err;
        }
        const children = Array.isArray(reply.content) ? reply.content : [];
        const digest = children.find((entry) => typeof entry === 'object' && entry !== null && entry.tag === 'digest');
        if (!digest) {
            await this.ensurePreKeyUpload();
            throw new errors_js_1.SessionError('digest-missing', 'the key-bundle digest reply carried no digest node; a fresh bundle was uploaded');
        }
    }
    // ---- server session stanzas (HB-1026) --------------------------------
    /**
     * Route a server-initiated iq: pair-device starts (or feeds) the
     * QR chain, pair-success ends it. Every other iq is a response or
     * a domain stanza and passes through untouched — query responses
     * were already settled in routeNode before handlers run.
     */
    handleServerIq(node) {
        if (this.ended || !isServerStanza(node)) {
            return;
        }
        const children = Array.isArray(node.content) ? node.content : [];
        const pairDevice = children.find((entry) => typeof entry === 'object' && entry !== null && entry.tag === 'pair-device');
        if (pairDevice && node.attrs?.type === 'set' && node.attrs?.xmlns === 'md') {
            this.handlePairDevice(node, pairDevice);
            return;
        }
        const pairSuccess = children.some((entry) => typeof entry === 'object' && entry !== null && entry.tag === 'pair-success');
        if (pairSuccess) {
            // The QR chain has nothing left to do; completion itself
            // still lands through completePairing().
            this.stopQrChain();
            this.noteServerTime(node);
        }
    }
    handlePairDevice(stanza, pairDevice) {
        // Answer first: an unanswered pair-device iq is what made
        // the server drop the pairing session on its timer.
        const id = stanza.attrs?.id;
        if (typeof id === 'string' && id.length > 0) {
            try {
                this.sendNode({ tag: 'iq', attrs: { to: SERVER_JID, type: 'result', id } });
            }
            catch {
                // The send-poison close path owns a failed handoff.
                return;
            }
        }
        const refNodes = Array.isArray(pairDevice.content) ? pairDevice.content : [];
        for (const entry of refNodes) {
            if (typeof entry !== 'object' || entry === null || entry.tag !== 'ref') {
                continue;
            }
            const ref = entry.content instanceof Uint8Array
                ? Buffer.from(entry.content).toString('utf-8')
                : typeof entry.content === 'string'
                    ? entry.content
                    : undefined;
            // HB-1032: a ref rides verbatim into the comma-joined QR
            // payload, so whitespace/control/comma bytes would corrupt
            // its segment shape (or inject extra segments), and an
            // unbounded ref makes an unbounded QR. Reject the shape,
            // cap each ref, and cap the queue's total characters.
            if (ref === undefined ||
                ref.length === 0 ||
                ref.length > QR_REF_MAX_CHARS ||
                /[\s,\u0000-\u001f\u007f]/.test(ref) ||
                this.qrRefs.includes(ref)) {
                continue;
            }
            const queuedChars = this.qrRefs.reduce((total, queued) => total + queued.length, 0);
            if (this.qrRefs.length < QR_REF_LIMIT && queuedChars + ref.length <= QR_REF_QUEUE_MAX_CHARS) {
                this.qrRefs.push(ref);
            }
        }
        this.maybeStartQrChain();
    }
    /**
     * Start cycling QR refs when the machine is awaiting a scan.
     * Called from the pair-device handler and again after the
     * handshake opens (refs can arrive as early frames, before the
     * awaiting state is entered). A running chain is never doubled:
     * duplicate pair-device stanzas only appended their refs.
     */
    maybeStartQrChain() {
        if (this.qrChainActive || this.ended || this.machine.state !== 'awaiting-scan' || this.qrRefs.length === 0) {
            return;
        }
        this.qrChainActive = true;
        this.emitNextQr(true);
    }
    emitNextQr(first) {
        if (this.ended || this.machine.state !== 'awaiting-scan') {
            this.stopQrChain();
            return;
        }
        const ref = this.qrRefs.shift();
        if (ref === undefined) {
            this.stopQrChain();
            this.closeForServer(408, 'qr-refs-exhausted');
            return;
        }
        const creds = this.currentCreds;
        if (!creds) {
            this.stopQrChain();
            this.closeForServer(500, 'qr-material-missing');
            return;
        }
        // The ADV secret is part of the QR payload; fresh creds carry
        // one from creation, host-supplied creds may not — mint it
        // here so the emitted QR can actually scan, and keep it on
        // the live creds for the pairing completion.
        if (!creds.advSecretKey) {
            creds.advSecretKey = (0, node_crypto_1.randomBytes)(32);
        }
        const platformId = this.payloadOptions.devicePropsPlatformType;
        const value = PAIRING_QR_PREFIX +
            [
                ref,
                Buffer.from(creds.noiseKey.publicKey).toString('base64'),
                Buffer.from(creds.identityKey.publicKey).toString('base64'),
                Buffer.from(creds.advSecretKey).toString('base64'),
                String(typeof platformId === 'number' && Number.isInteger(platformId) && platformId >= 0
                    ? platformId
                    : DEFAULT_COMPANION_PLATFORM_ID)
            ].join(',');
        const lifetimeMs = this.qrTimeoutMs ?? (first ? DEFAULT_QR_FIRST_TIMEOUT_MS : DEFAULT_QR_TIMEOUT_MS);
        // HB-1028: the pairing machine caps QR reissues per attempt
        // (6) well below this queue's bound (QR_REF_LIMIT 32), so a
        // long ref chain — or a budget spent before the chain
        // starts — makes transition() throw here. Unguarded, that
        // throw escaped the rotation timer as an uncaughtException
        // (or was swallowed on the iq route, wedging the chain
        // with qrChainActive stuck true). End the chain the same
        // observable way ref exhaustion does: structured 408.
        try {
            this.transition('challenge-reissued');
            this.events.emit('qr', { value, expiresAt: Date.now() + lifetimeMs });
        }
        catch {
            this.stopQrChain();
            this.closeForServer(408, 'qr-refs-exhausted');
            return;
        }
        this.qrTimer = setTimeout(() => {
            this.qrTimer = undefined;
            this.emitNextQr(false);
        }, lifetimeMs);
        this.qrTimer.unref?.();
    }
    stopQrChain() {
        if (this.qrTimer !== undefined) {
            clearTimeout(this.qrTimer);
            this.qrTimer = undefined;
        }
        this.qrChainActive = false;
        this.qrRefs = [];
    }
    /** HB-1033: halt QR rotation for a channel switch, keeping queued refs for the switch back. */
    pauseQrChain() {
        if (this.qrTimer !== undefined) {
            clearTimeout(this.qrTimer);
            this.qrTimer = undefined;
        }
        this.qrChainActive = false;
    }
    /**
     * Login accepted. The stanza carries no identity of its own —
     * only the account LID — so record that mapping when both sides
     * are known and stop the QR chain; a success without a complete
     * local identity updates nothing.
     */
    handleServerSuccess(node) {
        if (this.ended || !isServerStanza(node)) {
            return;
        }
        this.stopQrChain();
        this.noteServerTime(node);
        const lid = node.attrs?.lid;
        const meId = this.currentCreds?.me?.id;
        if (typeof lid === 'string' && lid.length > 0 && typeof meId === 'string' && meId.length > 0) {
            try {
                this.identity.link(meId, lid);
            }
            catch {
                // A malformed lid attr must not break the session.
            }
        }
    }
    /** Server refused the session: close with its code visible to the host, never swallowed. */
    handleServerFailure(node) {
        if (this.ended || !isServerStanza(node)) {
            return;
        }
        this.noteServerTime(node);
        const code = parseServerCloseCode(node.attrs?.reason);
        this.closeForServer(code, `connection-failure-${code}`);
    }
    /** Stream-level refusal: the first child names the reason, the code attr (when sane) is the status. */
    handleStreamError(node) {
        if (this.ended || !isServerStanza(node)) {
            return;
        }
        const children = Array.isArray(node.content) ? node.content : [];
        const reasonNode = children.find((entry) => typeof entry === 'object' && entry !== null && typeof entry.tag === 'string');
        // HB-1032: the reason tag lands in the host-visible close
        // reason; control bytes (a newline above all) would inject
        // log lines, so only a plain token shape passes through.
        const rawReason = reasonNode?.tag;
        const reason = typeof rawReason === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(rawReason) ? rawReason : 'unknown';
        const code = parseServerCloseCode(node.attrs?.code);
        this.closeForServer(code, `stream-error-${reason}`);
    }
    /**
     * HB-1035: answer an ib/offline_preview with one ib/offline_batch
     * request (count 100, the recorded wire shape) so the server
     * drains the offline backlog. Only while open, best-effort: a
     * failed send surfaces through the send-poison close path.
     * Other ib children (offline, edge_routing, downgrade_webclient)
     * carry no reply obligation in the recorded flow and pass
     * through to host handlers untouched. The dirty child is
     * deliberately not answered here either (F2): the recorded clean
     * reply (iq set, xmlns urn:xmpp:whatsapp:dirty, clean type
     * account_sync/groups) is only sent after the matching sync ran
     * — an app-state sync for account_sync, a participating-groups
     * fetch for groups — and the core owns neither (no app-state
     * sync surface, no groups service instance, no persisted
     * account-sync timestamp in the credentials). Cleaning without
     * syncing would tell the server the mark is handled while the
     * host never refreshed, so dirty passes to host handlers until
     * a sync owner exists to trigger.
     */
    handleIb(node) {
        // HB-1035 addendum 2: ib is a server session stanza like the
        // HB-1032 set — only the server itself may start an offline
        // drain; a peer-spoofed preview must not draw a batch request.
        if (this.ended || !this.isOpen || !isServerStanza(node)) {
            return;
        }
        const children = Array.isArray(node.content) ? node.content : [];
        const hasChild = (tag) => children.some((entry) => typeof entry === 'object' && entry !== null && entry.tag === tag);
        if (hasChild('offline')) {
            // Drain complete: the next preview is a new drain window.
            this.offlineBatchRequestedAt = 0;
        }
        if (!hasChild('offline_preview')) {
            return;
        }
        // HB-1035 addendum 2: coalesce previews inside one drain
        // window — one batch request per window, however many
        // previews the server repeats while it drains. The window
        // lapses on its own so a preview after a silent drain (no
        // ib/offline ever arrived) still draws a fresh request.
        const now = Date.now();
        if (now - this.offlineBatchRequestedAt < OFFLINE_BATCH_COALESCE_MS) {
            return;
        }
        this.offlineBatchRequestedAt = now;
        try {
            this.sendNode({
                tag: 'ib',
                attrs: {},
                content: [{ tag: 'offline_batch', attrs: { count: '100' } }]
            });
        }
        catch {
            // Best-effort drain request; never crash the receive loop.
        }
    }
    /**
     * HB-1035 addendum 1: ack one inbound message/notification/receipt
     * stanza from the client core — the recorded flow acks every such
     * stanza, and without the ack the server keeps the session in its
     * redelivery/offline state. Call stanzas are deliberately absent:
     * the host-wired call service already acks each one it processes,
     * so a core ack would double it. Only a stanza carrying both a
     * non-blank id and from can be acked; participant/type/recipient
     * echo when non-blank, and a message ack carries our own id as
     * `from` when known (recorded wire shape). Best-effort, never a
     * crash: a failed ack is a missed redelivery guard.
     */
    sendStanzaAck(node) {
        if (this.ended || !this.isOpen) {
            return;
        }
        const id = node.attrs?.id;
        const from = node.attrs?.from;
        if (!isNonBlankAttr(id) || !isNonBlankAttr(from)) {
            return;
        }
        const attrs = { class: node.tag, id, to: from };
        const participant = node.attrs?.participant;
        if (isNonBlankAttr(participant)) {
            attrs['participant'] = participant;
        }
        const recipient = node.attrs?.recipient;
        if (isNonBlankAttr(recipient)) {
            attrs['recipient'] = recipient;
        }
        const type = node.attrs?.type;
        if (isNonBlankAttr(type)) {
            attrs['type'] = type;
        }
        if (node.tag === 'message') {
            const meId = this.currentCreds?.me?.id;
            if (isNonBlankAttr(meId)) {
                attrs['from'] = meId;
            }
        }
        try {
            this.sendNode({ tag: 'ack', attrs });
        }
        catch {
            // Best-effort ack; the receive loop must not break on it.
        }
    }
    /**
     * Close the transport for a server-side verdict, carrying the
     * structured code/reason into onTransportClosed so the host's
     * 'close' event shows why instead of a bare transport drop.
     */
    closeForServer(code, reason) {
        this.stopQrChain();
        const transport = this.transport;
        if (!transport || this.ended) {
            return;
        }
        this.pendingServerClose = { code, reason };
        this.failureClose = true;
        this.closeTransportQuietly(transport);
    }
    /** Learn the server clock offset from a stanza's `t` attr (seconds), when it is sane. */
    noteServerTime(node) {
        const raw = node.attrs?.t;
        if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
            return;
        }
        const seconds = Number(raw);
        if (Number.isSafeInteger(seconds) && seconds > 0) {
            this.serverTimeOffsetMs = seconds * 1000 - Date.now();
        }
    }
    /**
     * HB-1023: start the application-level keepalive for the
     * session that just opened. Idempotent — a reconnect builds a
     * fresh transport but reuses this client, so any timer from
     * the previous connection is replaced, never doubled. The
     * interval is the sanitized keepAliveIntervalMs (default
     * 25s; 0/non-finite sanitize to the default, so there is no
     * off switch — the server requires the ping to hold the
     * session at all).
     */
    startKeepAlive() {
        this.stopKeepAlive();
        this.lastInboundAt = Date.now();
        const interval = this.keepAliveIntervalMs;
        this.keepAliveTimer = setInterval(() => {
            if (!this.isOpen || this.ended) {
                return;
            }
            // Liveness: nothing inbound for a whole interval plus
            // the grace the healthy flow allows means the peer is
            // gone however healthy the local socket looks. Close
            // through the failure path so recovery semantics
            // (attempt accounting, reconnect) own what happens
            // next instead of pinging a corpse forever.
            if (Date.now() - this.lastInboundAt > interval + 5_000) {
                this.failureClose = true;
                const transport = this.transport;
                if (transport) {
                    this.closeTransportQuietly(transport);
                }
                return;
            }
            // The iq ping is what actually holds the session: the
            // server answers it, and that answer refreshes
            // lastInboundAt through onTransportData. A failed ping
            // is not fatal by itself — the liveness check above
            // decides when silence becomes a lost connection.
            void this.query({
                tag: 'iq',
                attrs: { to: SERVER_JID, type: 'get', xmlns: 'w:p' },
                content: [{ tag: 'ping', attrs: {} }]
            }).catch(() => {
                // Best-effort ping; liveness owns the verdict.
            });
        }, interval);
        this.keepAliveTimer.unref?.();
    }
    stopKeepAlive() {
        if (this.keepAliveTimer !== undefined) {
            clearInterval(this.keepAliveTimer);
            this.keepAliveTimer = undefined;
        }
    }
    ensurePreKeyUpload() {
        if (this.preKeyUploadInFlight) {
            return this.preKeyUploadInFlight;
        }
        const run = this.runPreKeyUpload();
        this.preKeyUploadInFlight = run;
        const clear = () => {
            if (this.preKeyUploadInFlight === run) {
                this.preKeyUploadInFlight = undefined;
            }
        };
        run.then(clear, clear);
        return run;
    }
    async runPreKeyUpload() {
        await this.runPreKeyPass(() => this.executePreKeyUpload());
    }
    async executePreKeyUpload() {
        try {
            // Pass one mints no one-time keys: it only guarantees a local
            // signed pre-key exists and reports whether it changed.
            const initial = await this.boundPreKeyCall(() => this.signal.ownPreKeyBundle({ oneTimeCount: 0 }), 'ownPreKeyBundle');
            // HB-895 add. 5: validate the resolved shape before the
            // derefs below (signedPreKeyChanged, preKeys.length).
            assertOwnPreKeyBundleShape(initial);
            const serverCount = await this.queryServerPreKeyCount();
            if (serverCount !== undefined &&
                serverCount >= PREKEY_SUFFICIENT_COUNT &&
                !initial.signedPreKeyChanged &&
                !this.unpublishedSignedRotation) {
                this.events.emit('prekeys.upload', { status: 'sufficient', serverCount });
                return;
            }
            const bundle = await this.boundPreKeyCall(() => this.signal.ownPreKeyBundle({ oneTimeCount: PREKEY_UPLOAD_COUNT }), 'ownPreKeyBundle');
            assertOwnPreKeyBundleShape(bundle, true);
            await this.boundPreKeyUpload(this.uploadPreKeyBundle(bundle));
            this.unpublishedSignedRotation = false;
            this.events.emit('prekeys.upload', {
                status: 'uploaded',
                uploaded: bundle.preKeys.length,
                ...(serverCount !== undefined ? { serverCount } : {})
            });
        }
        catch (err) {
            this.events.emit('prekeys.upload', { status: 'failed', code: err instanceof errors_js_1.KernelError ? err.code : 'unknown' });
        }
    }
    /** Server-side one-time pre-key count; undefined when the query or its parse fails — the caller then uploads anyway. */
    async queryServerPreKeyCount() {
        try {
            const reply = await this.query({
                tag: 'iq',
                attrs: { to: SERVER_JID, type: 'get', xmlns: 'encrypt' },
                content: [{ tag: 'count', attrs: {} }]
            });
            // HB-520 addendum 2: an iq error reply carrying a count
            // child is still a refusal; trusting it reported the pool
            // sufficient and skipped replenishment. The throw lands in
            // the catch below: undefined, and the caller uploads.
            (0, iq_js_1.requireIqResult)(reply, 'prekey-count');
            const children = Array.isArray(reply.content) ? reply.content : [];
            const countNode = children.find((entry) => typeof entry === 'object' && entry !== null && entry.tag === 'count');
            const raw = countNode?.attrs?.value;
            // HB-874 addendum 2: strict decimal parse — Number(raw)
            // fabricated a count from non-decimal wire forms
            // ('0x1e'/'3e1' both read as 30) and skipped the
            // replenishment upload. Anything but plain digits
            // within safe-integer range is unusable: undefined,
            // and the caller uploads anyway.
            if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
                return undefined;
            }
            const parsed = Number(raw);
            return Number.isSafeInteger(parsed) ? parsed : undefined;
        }
        catch {
            return undefined;
        }
    }
    async uploadPreKeyBundle(bundle) {
        // HB-895 addendum 8: registrationId()/identityKeyPair() were
        // bare awaits whose resolved values were encoded unchecked —
        // a string registration id uploaded as [0,0,0,0], -1 wrapped,
        // a 3-byte identity shipped, and a sync throw degraded to an
        // unstructured 'unknown'. Both calls ride the same bounded
        // host-call boundary as ownPreKeyBundle, and both resolved
        // values are shape-judged before anything is encoded (the
        // recovery-receipt validation pattern).
        let registrationId;
        let identity;
        try {
            registrationId = await this.boundPreKeyCall(() => this.signal.registrationId(), 'registrationId');
            identity = await this.boundPreKeyCall(() => this.signal.identityKeyPair(), 'identityKeyPair');
        }
        catch (err) {
            if (err instanceof errors_js_1.KernelError) {
                throw err;
            }
            throw new errors_js_1.SessionError('prekey-bundle-failed', `the signal provider call failed during pre-key upload: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (!Number.isInteger(registrationId) || registrationId < 0 || registrationId > 0xff_ff_ff_ff) {
            throw new errors_js_1.SessionError('prekey-bundle-failed', 'the signal provider resolved "registrationId" with a value outside the unsigned 32-bit range');
        }
        const identityPublicKey = identity !== null && typeof identity === 'object' ? identity.publicKey : undefined;
        if (!(identityPublicKey instanceof Uint8Array) || (identityPublicKey.length !== 32 && identityPublicKey.length !== 33)) {
            throw new errors_js_1.SessionError('prekey-bundle-failed', 'the signal provider resolved "identityKeyPair" without a 32/33-byte public key');
        }
        // HB-1026: the recorded upload wire shape — registration, type,
        // identity, list and skey as siblings under the iq. The old
        // v3-invented wrapper (<key><registration-id>…) was never a
        // shape the server accepts. Key values go out as the raw
        // 32-byte form; the signal store's 0x05 type prefix is stripped.
        const rawKey = (key) => key.length === 33 && key[0] === 0x05 ? key.subarray(1) : key;
        const node = {
            tag: 'iq',
            attrs: { to: SERVER_JID, type: 'set', xmlns: 'encrypt' },
            content: [
                { tag: 'registration', attrs: {}, content: u32be(registrationId) },
                { tag: 'type', attrs: {}, content: Uint8Array.of(5) },
                { tag: 'identity', attrs: {}, content: rawKey(identityPublicKey) },
                {
                    tag: 'list',
                    attrs: {},
                    content: bundle.preKeys.map((key) => ({
                        tag: 'key',
                        attrs: {},
                        content: [
                            { tag: 'id', attrs: {}, content: u24be(key.keyId) },
                            { tag: 'value', attrs: {}, content: rawKey(key.keyPair.publicKey) }
                        ]
                    }))
                },
                {
                    tag: 'skey',
                    attrs: {},
                    content: [
                        { tag: 'id', attrs: {}, content: u24be(bundle.signedPreKey.keyId) },
                        { tag: 'value', attrs: {}, content: rawKey(bundle.signedPreKey.keyPair.publicKey) },
                        { tag: 'signature', attrs: {}, content: bundle.signedPreKey.signature }
                    ]
                }
            ]
        };
        // An iq error reply is a refusal, not a publication (HB-520
        // add. 1): query() resolves any stanza with a matching id, so
        // the result passes the same requireIqResult gate the domain
        // services use — a rejected upload surfaces as 'iq/error' and
        // the callers report 'prekeys.upload' failed, never a
        // fabricated 'uploaded'.
        const reply = await this.query(node);
        (0, iq_js_1.requireIqResult)(reply, 'prekey-upload');
    }
    startSignedPreKeyRotation() {
        if (this.rotationTimer !== undefined || this.signedPreKeyRotationMs <= 0 || this.ended) {
            return;
        }
        this.rotationTimer = setInterval(() => {
            void this.rotateSignedPreKey().catch(() => {
                // rotateSignedPreKey already reports through the
                // 'prekeys.upload' event; nothing may escape the timer.
            });
        }, this.signedPreKeyRotationMs);
        this.rotationTimer.unref?.();
    }
    stopSignedPreKeyRotation() {
        if (this.rotationTimer !== undefined) {
            clearInterval(this.rotationTimer);
            this.rotationTimer = undefined;
        }
    }
    // ---- internals ---------------------------------------------------------
    /**
     * Dispatch a machine event and announce it. The dispatch result is
     * returned: when it reports the attempt budget spent, the machine is
     * driven on to `failed` at once (the dedicated attempts-exhausted
     * edge) instead of sitting in recovering to be retried forever.
     * Callers that schedule reconnects read the result — or the
     * resulting `failed` state — before scheduling anything.
     */
    transition(event) {
        const from = this.machine.state;
        const result = this.machine.dispatch(event);
        this.events.emit('pairingState', { from, to: this.machine.state, event });
        if (result.attemptsExhausted && this.machine.can('attempts-exhausted')) {
            const exhaustedFrom = this.machine.state;
            this.machine.dispatch('attempts-exhausted');
            this.events.emit('pairingState', { from: exhaustedFrom, to: this.machine.state, event: 'attempts-exhausted' });
        }
        // Every event that moves the attempt window — a consumed
        // attempt, the exhaustion it causes, or a reset/validation that
        // clears it — persists the new window through the creds store,
        // so a restart resumes the same count (spec Bagian 9/10).
        if (event === 'attempt-failed' ||
            event === 'transport-lost' ||
            event === 'attempts-exhausted' ||
            event === 'reset' ||
            event === 'validation-ok') {
            this.persistPairingWindow();
        }
        return result;
    }
    runConnect(fromTimer) {
        if (this.ended) {
            return Promise.reject(new errors_js_1.SessionError('client-closed', 'the client has been closed'));
        }
        // A real attempt supersedes a warm-up job that has not started
        // yet: cancel it observably and start now instead of letting
        // its timer fire into an attempt that is already running. A
        // running warm-up job is untouched — this call joins its
        // attempt through the in-flight dedupe below.
        this.cancelScheduledPrewarm('superseded-by-connect');
        if (this.isOpen) {
            return Promise.resolve();
        }
        if (this.connectInFlight) {
            // HB-920: a joiner must not inherit a TIMER attempt's
            // swallowed failure — doConnect(fromTimer) resolves on
            // failure by design (the timer loop owns the retry), so
            // a manual connect() or prewarm job joining that attempt
            // resolved too and reported a live session that never
            // opened. The joiner gets a derived promise: it resolves
            // only when the joined attempt actually opened the
            // session, and rejects otherwise. The attempt's owner
            // keeps the original promise and its own semantics.
            const joined = this.connectInFlight;
            return joined.then(() => {
                if (this.ended) {
                    throw new errors_js_1.SessionError('client-closed', 'the client has been closed');
                }
                if (!this.isOpen) {
                    throw new errors_js_1.SessionError('not-open', `the joined connection attempt settled without opening the session (state: ${this.machine.state})`);
                }
            });
        }
        const attempt = this.doConnect(fromTimer);
        this.connectInFlight = attempt;
        const clear = () => {
            if (this.connectInFlight === attempt) {
                this.connectInFlight = undefined;
            }
        };
        attempt.then(clear, clear);
        return attempt;
    }
    /**
     * Build one attempt's transport through the host factory,
     * validating the result before anything dereferences it (HB-797).
     * A factory that resolves to a non-transport (null, `{}`, a
     * partial object) fails the attempt with a structured SessionError
     * through the ordinary attempt-failed path, exactly like a
     * transport whose connect() fails; so does a factory that is not
     * callable at all, whose invocation throws a raw TypeError. A
     * factory that throws a structured error of its own keeps it —
     * that is the host's own failure surface, not a shape problem.
     */
    buildTransport() {
        let transport;
        try {
            transport = this.transportFactory(this.url);
        }
        catch (err) {
            if (err instanceof errors_js_1.KernelError) {
                throw err;
            }
            throw new errors_js_1.SessionError('invalid-transport', 'the transport factory threw instead of returning a transport', {
                reason: err instanceof Error ? err.message : String(err)
            });
        }
        if (!hasTransportShape(transport)) {
            throw new errors_js_1.SessionError('invalid-transport', 'the transport factory returned a value that is not a transport');
        }
        return transport;
    }
    async doConnect(fromTimer) {
        // True until the machine has been walked to `connecting`: a
        // failure while this holds came from loadCredsOnce() — the store
        // load, the creds normalization boundary, or the pairing-window
        // restore — before any attempt started (HB-567).
        let preAttempt = true;
        try {
            await this.loadCredsOnce();
            if (this.ended) {
                // end() finished while the store load was in flight
                // (HB-690 add. 2): the machine is already closed, so
                // announcing 'connecting' now would contradict the
                // terminal state on a dead client. Mirror of the
                // post-transport check below.
                throw new errors_js_1.SessionError('client-closed', 'the client was closed while credentials were loading');
            }
            this.events.emit('connection', { state: fromTimer ? 'reconnecting' : 'connecting' });
            this.moveToConnecting();
            preAttempt = false;
            // HB-930 facet 1: a fresh attempt re-arms the reconnect
            // timer. Exhaustion stops it (sticky), and a manual
            // connect after the pairing window shifts is a legal
            // fresh attempt — without the re-arm its failure path
            // announced 'reconnecting' and then schedule() no-op'ed
            // on the stopped timer, stranding the machine in
            // `recovering` with budget left.
            this.reconnectTimer.rearm();
            const transport = this.buildTransport();
            this.transport = transport;
            this.failureClose = false;
            this.sendPoisoned = false;
            // HB-726: the old reassembler owns a deadline timer that
            // must not outlive it — replacing it without disposing
            // lets the stale timer fire later and close this fresh,
            // healthy transport. Dispose is idempotent.
            this.reassembler.dispose();
            this.reassembler = this.createReassembler();
            this.earlyFrames = [];
            this.earlyFramesBytes = 0;
            // HB-895 add. 3: the subscriptions are built
            // incrementally and each subscribe is wrapped — the
            // literal array let a synchronously-throwing subscribe
            // escape connect() as the host's raw error, and because
            // the assignment never completed, the handlers that HAD
            // registered were never unsubscribed (detachTransport
            // reads this.transportOffs). Registering into the field
            // one at a time means the catch path's detach releases
            // exactly what registered, and a throwing subscribe
            // surfaces as a structured SessionError.
            this.transportOffs = [];
            this.transportOffs.push(this.subscribeTransport(() => transport.onData((data) => this.onTransportData(transport, data))));
            this.transportOffs.push(this.subscribeTransport(() => transport.onClose((info) => this.onTransportClosed(transport, info))));
            this.transportOffs.push(this.subscribeTransport(() => transport.onError(() => {
                // Transport errors surface through the close path and the
                // connect() rejection; no separate public channel exists.
            })));
            // A host transport whose connect() never settles must not
            // park connect() forever (HB-771): the default transport
            // bounds itself, but an injected factory's transport is
            // raced against the same connect budget here. The call
            // itself goes through hostCall (HB-895 add. 1): evaluated
            // as a bare race argument, a synchronous throw from the
            // transport escaped before the race was even constructed.
            await this.raceWithBound(this.hostCall(() => transport.connect(), 'connect-failed', 'the transport failed to connect'), this.connectTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS, new errors_js_1.TransportError('connect-timeout', `the transport did not connect within ${this.connectTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS}ms`));
            if (this.ended) {
                // end() ran while the transport was still connecting: it
                // already closed and disposed this transport, so the
                // attempt must die here — starting the handshake would
                // send frames on a shut-down client and park a frame
                // waiter (and its timer) that end() can no longer reach.
                throw new errors_js_1.SessionError('client-closed', 'the client was closed while the transport was connecting');
            }
            // HB-898 add. 1: a close that landed while connect() was
            // in flight already ran onTransportClosed, which detached
            // this transport and — the session never having opened —
            // recorded nothing else. Without this re-check the
            // attempt would announce 'transport-open' and start the
            // handshake on a dead transport, tripping over it only
            // at the first send (or parking until the handshake
            // timeout when send() no-ops on a closed transport).
            this.assertTransportAttached(transport);
            if (this.machine.state === 'connecting') {
                this.transition('transport-open');
            }
            await this.runHandshake(transport);
            if (this.ended) {
                // end() ran while the handshake was in flight — parked
                // in its async dispose phase, or called from a stanza
                // handler during early-frame processing (HB-690 +
                // add. 1): the session must not be marked open, no
                // 'open' event may fire, and connect() must not
                // resolve on a client the host already closed. Mirror
                // of the post-transport check above.
                throw new errors_js_1.SessionError('client-closed', 'the client was closed while the handshake was running');
            }
            this.isOpen = true;
            this.reconnectTimer.reset();
            if (this.machine.state === 'handshake') {
                if (this.currentCreds?.me && !(0, pairing_code_js_1.hasProvisionalPairingMarkers)(this.currentCreds)) {
                    if (this.unpersistedRegistration) {
                        // HB-750 addendum: these credentials are a
                        // server-issued registration whose finishPairing
                        // save FAILED — they exist only in memory, and
                        // no public API could persist them after a
                        // promotion. Persist BEFORE promoting: a failed
                        // save fails this attempt (and charges it)
                        // instead of registering an identity the next
                        // restart would lose.
                        await this.saveCredsBounded((0, creds_js_1.snapshotCredentials)(this.currentCreds));
                        // HB-827 (+ add. 1): the save above is an
                        // await — the transport may have dropped, or
                        // end() may have run, while it was in flight.
                        // Promoting (or emitting 'creds') from here
                        // would announce a registration over a dead
                        // transport, or after 'close'. Mirror
                        // finishPairing's post-save liveness guard:
                        // fail the attempt instead, so the ordinary
                        // attempt-failed + reconnect path owns what
                        // happens next — and leave
                        // unpersistedRegistration set, so the next
                        // attempt retries the persist before it may
                        // promote.
                        if (this.ended) {
                            throw new errors_js_1.SessionError('client-closed', 'the client was closed while the recovered registration was being persisted', {
                                state: this.machine.state
                            });
                        }
                        if (!this.transport || this.machine.state !== 'handshake') {
                            throw new errors_js_1.SessionError('transport-closed', 'the transport was lost while the recovered registration was being persisted', { state: this.machine.state });
                        }
                        this.unpersistedRegistration = false;
                        this.events.emit('creds', { creds: publicCredsView(this.currentCreds) });
                        this.pairingCodeManager.markPairingCompleted();
                    }
                    // Spec Bagian 5: handshake finished, prior session
                    // acknowledged — straight to registered. A `me`
                    // carrying provisional pairing-code markers is NOT
                    // an acknowledged session (HB-611): it falls through
                    // to the awaiting branch below, so a reconnect
                    // mid-wait returns to the pending pairing instead of
                    // promoting an unregistered identity to registered.
                    this.transition('validation-ok');
                }
                else if (this.pairingMode === 'code') {
                    this.transition('handshake-done-code');
                }
                else {
                    this.transition('handshake-done');
                }
            }
            this.events.emit('connection', { state: 'open' });
            // HB-1023: the session is open — start holding it with
            // the iq ping keepalive (registered and pairing states
            // alike; both die idle without it).
            this.startKeepAlive();
            // HB-1026: refs may have arrived as early frames before
            // the awaiting state was entered; start the chain now.
            this.maybeStartQrChain();
            if (this.machine.state === 'registered') {
                this.onRegistered();
            }
        }
        catch (err) {
            this.cleanupFailedAttempt();
            let exhausted = false;
            if (!this.ended &&
                (this.machine.state === 'connecting' || this.machine.state === 'handshake' || this.machine.state === 'registered')) {
                // The `ended` guard mirrors the pre-attempt branch below
                // (HB-567 facet 3): a failure caused by end() itself —
                // its client-closed rejection of the frame waiter — is
                // a host abort, not a pairing attempt, and must not
                // spend budget or persist a spent window. The
                // `registered` arm is HB-721 add. 1: a registered
                // session's failed reconnect counts against the same
                // budget, so its loop can reach `failed` (and the
                // resetPairing() escape) instead of retrying forever.
                try {
                    // transition() drives the machine on to failed itself
                    // when this failure spends the attempt budget.
                    exhausted = this.transition('attempt-failed').attemptsExhausted;
                }
                catch {
                    // The machine may already have been moved by the close
                    // path; a failed attempt must not mask the real error.
                }
            }
            else if (preAttempt && !this.ended && (this.machine.state === 'idle' || this.machine.state === 'recovering')) {
                // HB-567: the failure happened before the attempt started,
                // so the connecting/handshake branch above can never fire
                // for it — yet the reconnect branch below would happily
                // reschedule forever (a persistently broken store looped
                // load() unbounded, state stuck in idle, never failed).
                // A pre-attempt cycle IS a pairing attempt for budget
                // purposes (spec Bagian 10): walk the machine to
                // connecting along its legal edges and dispatch
                // attempt-failed, so five consecutive load failures spend
                // the budget, land in `failed`, and stop the loop — the
                // same endpoint the normal transport-failure path reaches.
                exhausted = this.consumePreAttemptFailure();
            }
            else if (preAttempt && this.machine.state === 'failed') {
                // The budget was already spent before this cycle (e.g. a
                // restored window): nothing may be scheduled from here.
                exhausted = true;
            }
            else if (err instanceof errors_js_1.SessionError && err.code === 'session/attempts-exhausted') {
                // The retry itself was refused: the budget was already
                // spent before this attempt started.
                exhausted = true;
                if (this.machine.can('attempts-exhausted')) {
                    try {
                        this.transition('attempts-exhausted');
                    }
                    catch {
                        // Already failed or closed; the exhausted state stands.
                    }
                }
            }
            if (exhausted) {
                // The machine stays in failed until the window shifts or
                // the caller resets it (spec pairing Bagian 5/10): stop
                // the timer so no further tick can restart the loop, and
                // schedule nothing. The pairingState event for
                // attempts-exhausted already announced the cooldown.
                this.reconnectTimer.stop();
            }
            else if (!this.ended && this.reconnectEnabled) {
                this.events.emit('connection', { state: 'reconnecting' });
                this.reconnectTimer.schedule();
            }
            if (fromTimer) {
                return;
            }
            throw err;
        }
    }
    async loadCredsOnce() {
        if (this.credsLoaded) {
            return;
        }
        // The loaded flag is set only after a load actually succeeded,
        // on each success path below: a store failure must leave the
        // next connect() free to retry the load instead of running the
        // whole session on credentials that were never read (HB-532).
        // "Succeeded" includes the pairing-window restore: setting the
        // flag before restorePairingWindow() would let a throwing
        // window read latch the flag, so every later cycle skipped the
        // restore and ran on a silently fresh attempt budget (HB-558
        // facet). The flag is therefore the LAST step of each path.
        if (this.initialCreds) {
            this.currentCreds = (0, creds_js_1.normalizeCredentials)(this.initialCreds);
            await this.restorePairingWindow();
            await this.seedSignalIdentityFromCreds(this.currentCreds);
            this.credsLoaded = true;
            return;
        }
        const stored = await this.withStoreTimeout('load', () => this.credsStore.load());
        if (stored) {
            // Store output passes the same single normalization point as
            // every other creds source (invariant B): a corrupt load is a
            // structured validation failure here, not a raw TypeError or
            // a misattributed handshake failure later.
            this.currentCreds = normalizeLoadedCreds(stored);
            await this.restorePairingWindow();
            await this.seedSignalIdentityFromCreds(this.currentCreds);
            this.credsLoaded = true;
            return;
        }
        // Fresh identity material for a first pairing. Nothing is saved
        // yet: unregistered creds only reach the store via completePairing.
        this.currentCreds = (0, creds_js_1.normalizeCredentials)({
            identityKey: pairOf((0, crypto_js_1.generateX25519KeyPair)()),
            noiseKey: pairOf((0, crypto_js_1.generateX25519KeyPair)()),
            registrationId: Math.floor(Math.random() * 16384),
            // HB-1026: the pairing QR payload carries the ADV secret;
            // a fresh identity must mint one or no QR can scan.
            advSecretKey: (0, node_crypto_1.randomBytes)(32)
        });
        await this.restorePairingWindow();
        await this.seedSignalIdentityFromCreds(this.currentCreds);
        this.credsLoaded = true;
    }
    /**
     * Seed the default signal provider's identity from the loaded
     * credentials (HB-733): the ClientHello's eIdent is
     * creds.identityKey, so the provider that builds pre-key bundles
     * must hold the SAME identity and registrationId — the migration
     * path already derives them from the creds, and the native path
     * must not diverge from its own contrast. Host-supplied providers
     * are the host's to seed; only the provider this client created
     * is seeded here. Representation translation at the boundary:
     * creds hold the identity public key as 32 raw bytes, the signal
     * store holds the 33-byte 0x05-prefixed form.
     */
    async seedSignalIdentityFromCreds(creds) {
        const provider = this.ownedSignalProvider;
        if (!provider) {
            return;
        }
        await provider.seedIdentity(signalSeedOf(creds));
    }
    /**
     * Restore the persisted pairing attempt window (spec Bagian 9/10),
     * when the creds store carries one: the budget is per creds identity
     * and computed from the stored timestamps, so a restart continues
     * the running window instead of re-arming a fresh budget.
     */
    async restorePairingWindow() {
        const store = this.credsStore;
        const loadPairingWindow = store.loadPairingWindow;
        if (typeof loadPairingWindow !== 'function') {
            return;
        }
        const snapshot = await this.withStoreTimeout('loadPairingWindow', () => loadPairingWindow.call(store));
        if (snapshot) {
            this.machine.restoreAttemptWindow(snapshot);
        }
    }
    /**
     * Race one credential-store save against the configured store
     * timeout (HB-685 add.1): the same budget the pairing-code path
     * races through its saveCredsBounded (the manager is wired with
     * saveTimeoutMs = credsLoadTimeoutMs). A host store that never
     * settles must fail the save with a structured error instead of
     * parking its caller forever. The save is invoked through
     * hostCall (HB-895): evaluated as a bare race argument, a store
     * whose save() throws SYNCHRONOUSLY escaped the race entirely —
     * on the unpersisted-registration branch of doConnect that raw
     * error reached connect() with no code. The timer is owned here
     * and always cleared; the losing store promise keeps the race's
     * handlers, so a late settlement can never surface as an orphan
     * rejection.
     */
    async saveCredsBounded(creds) {
        // HB-924: a save that loses the timeout race keeps writing
        // in the background — when it finally lands, the store can
        // hold credentials this client has already moved past (a
        // retry's newer identity, HB-820). The race itself is
        // unchanged, so a never-settling save still fails its
        // caller at the bound; but a save that settles AFTER its
        // race timed out triggers a best-effort repair: the
        // CURRENT live credentials are persisted again, so the
        // store converges back to memory (the HB-819 add. 1
        // repair pattern). The repair never runs after end() —
        // a successor client owns the shared store by then.
        const snapshot = (0, creds_js_1.snapshotCredentials)(creds);
        const underlying = this.hostCall(() => this.credsStore.save(snapshot), 'creds-save-failed', 'the credential store failed to save');
        this.credsSavesInFlight.add(underlying);
        let timedOut = false;
        underlying.then(() => {
            this.credsSavesInFlight.delete(underlying);
            if (timedOut) {
                this.repairStoreAfterLateSave(snapshot);
            }
        }, () => {
            this.credsSavesInFlight.delete(underlying);
            // A rejected save lands nothing; the race below
            // surfaces the failure to this save's caller.
        });
        let timer;
        try {
            await Promise.race([
                underlying,
                new Promise((_resolve, reject) => {
                    timer = setTimeout(() => {
                        timedOut = true;
                        reject(new errors_js_1.SessionError('creds-save-timeout', `the credential store did not answer "save" within ${this.credsLoadTimeoutMs}ms`, { operation: 'save', timeoutMs: this.credsLoadTimeoutMs }));
                    }, this.credsLoadTimeoutMs);
                    timer.unref?.();
                })
            ]);
        }
        finally {
            if (timer !== undefined) {
                clearTimeout(timer);
            }
        }
    }
    /**
     * HB-924 repair: a timed-out save landed late. Re-persist the
     * live credentials so the store matches memory again. Skipped
     * when the client has ended (a successor owns the store), when
     * the live credentials ARE the late snapshot, and when this
     * exact live object was already the subject of a repair — the
     * last guard keeps a permanently stalling store from spinning
     * an endless repair chain.
     */
    repairStoreAfterLateSave(lateSnapshot) {
        if (this.ended) {
            return;
        }
        const live = this.currentCreds;
        if (live === undefined || live === this.lastSaveRepair || sameCredsIdentity(live, lateSnapshot)) {
            return;
        }
        this.lastSaveRepair = live;
        void this.saveCredsBounded(live).catch(() => {
            // Best-effort repair: a failed repair leaves the
            // divergence to the next save.
        });
    }
    /**
     * Invoke one host-port call so a SYNCHRONOUS throw cannot
     * escape (HB-895 + add. 1): the call runs inside this method,
     * so a sync throw is caught here and rethrown as the site's
     * SessionError instead of bypassing every bound the caller
     * built for it — the ports' methods used to be evaluated as
     * race ARGUMENTS, so a sync throw left connect() holding a
     * raw error with no `code` before the race even existed.
     * Only the synchronous throw is wrapped: a promise the port
     * returns is adopted untouched, so an ASYNC rejection keeps
     * the port's own error and message exactly as before this
     * helper existed (the HB-532 / HB-558 / HB-797 pins), and a
     * structured KernelError — thrown or rejected — is never
     * re-labelled either.
     */
    /**
     * One transport subscription with the host-boundary wrap
     * (HB-895 add. 3): a host transport whose onData/onClose/
     * onError throws synchronously surfaces as a structured
     * SessionError, never the raw host error.
     */
    subscribeTransport(subscribe) {
        try {
            return subscribe();
        }
        catch (err) {
            if (err instanceof errors_js_1.KernelError) {
                throw err;
            }
            throw new errors_js_1.SessionError('subscribe-failed', `the transport threw while subscribing to its events: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    async hostCall(call, code, what) {
        let pending;
        try {
            pending = call();
        }
        catch (err) {
            if (err instanceof errors_js_1.KernelError) {
                throw err;
            }
            throw new errors_js_1.SessionError(code, `${what}: ${err instanceof Error ? err.message : String(err)}`);
        }
        return pending;
    }
    /**
     * Re-validate that the attempt's transport is still the attached
     * one (HB-898 + add. 1): a transport close can land at any await
     * gap — or synchronously inside connect()/send() itself — and
     * run onTransportClosed, which detaches the transport. A
     * mid-handshake close cannot tell itself apart from a
     * post-handshake one (the session never opened), so the close
     * path transitions nothing and schedules nothing; the connect
     * path must notice the detachment itself at each step, or it
     * would resurrect a cipher over the dead transport and report
     * a zombie-open session (HB-898 facet A), or park in
     * waitForFrame for a hello that can never arrive (facet B).
     */
    assertTransportAttached(transport) {
        if (this.transport !== transport) {
            throw new errors_js_1.SessionError('transport-closed', 'the transport closed during the connection attempt');
        }
    }
    /**
     * Race one host-port promise against a bound (HB-748 / HB-767 /
     * HB-771): an injected port that never settles — version fetch,
     * signal provider, transport connect — must fail its caller with a
     * structured error instead of parking it forever. The timer is
     * owned here and always cleared; the losing promise keeps the
     * race's handlers, so a late settlement can never surface as an
     * orphan rejection.
     */
    async raceWithBound(promise, timeoutMs, error) {
        let timer;
        try {
            return await Promise.race([
                promise,
                new Promise((_resolve, reject) => {
                    timer = setTimeout(() => reject(error), timeoutMs);
                    timer.unref?.();
                })
            ]);
        }
        finally {
            if (timer !== undefined) {
                clearTimeout(timer);
            }
        }
    }
    /**
     * Race one credential-store read against the configured load
     * timeout (HB-685): a host store that never settles (locked file,
     * wedged network store) must fail the connect attempt with a
     * structured error — feeding the ordinary attempt-budget path —
     * instead of parking connect() forever with no event, no
     * rejection and no reconnect. The read is passed as a thunk and
     * invoked through hostCall (HB-895): evaluated as a bare race
     * argument, a store method that throws SYNCHRONOUSLY escaped
     * before the race was even constructed and left connect() with
     * a raw, code-less error. The timer is owned here and always
     * cleared; the losing store promise keeps the race's handlers, so
     * a late settlement can never surface as an orphan rejection.
     */
    async withStoreTimeout(operation, read) {
        let timer;
        try {
            return await Promise.race([
                this.hostCall(read, 'creds-load-failed', `the credential store failed to answer "${operation}"`),
                new Promise((_resolve, reject) => {
                    timer = setTimeout(() => {
                        reject(new errors_js_1.SessionError('creds-load-timeout', `the credential store did not answer "${operation}" within ${this.credsLoadTimeoutMs}ms`, { operation, timeoutMs: this.credsLoadTimeoutMs }));
                    }, this.credsLoadTimeoutMs);
                    timer.unref?.();
                })
            ]);
        }
        finally {
            if (timer !== undefined) {
                clearTimeout(timer);
            }
        }
    }
    /**
     * Persist the machine's current attempt window through the creds
     * store, when it supports the companion contract. Fire-and-forget
     * with the rejection caught: window persistence must never break a
     * pairing transition, and no promise is left orphaned.
     */
    persistPairingWindow() {
        const store = this.credsStore;
        const savePairingWindow = store.savePairingWindow;
        if (typeof savePairingWindow !== 'function') {
            return;
        }
        const snapshot = this.machine.snapshotAttemptWindow();
        // Serialize the writes on one per-client chain (HB-732): two
        // transitions in quick succession issue window writes in
        // machine order, but an async store without its own
        // serialization could LAND them out of order — the stale
        // write then refunds pairing attempts (or cancels a reset)
        // after a restart. Chaining means write N+1 does not start
        // until write N has settled. The chain itself never rejects:
        // a failed write degrades the budget to in-memory for this
        // process and the transition stands — and a store whose
        // savePairingWindow throws SYNCHRONOUSLY degrades exactly
        // like an async rejection (HB-701), because the call now
        // happens inside the chain's callback, never inside
        // transition() itself.
        const write = this.pairingWindowWriteChain.then(() => this.runPairingWindowWrite(savePairingWindow, store, snapshot));
        this.pairingWindowWriteChain = write.catch(() => {
            // See the note above: window persistence must never break
            // a pairing transition, and no promise is left orphaned.
        });
    }
    /**
     * One pairing-window write, bounded by the same store budget as
     * every other credential-store path (HB-949): this was the only
     * store write on the connect path with no bound, and because the
     * writes are chained, ONE savePairingWindow that never settles
     * wedged every later window write behind it — the attempt budget
     * silently froze at its pre-wedge value and was refunded after a
     * restart. Racing the write against credsLoadTimeoutMs breaks
     * the chain at the bound: the wedged write is abandoned (its
     * late settlement, if any, is just a stale window write) and
     * the next write proceeds. The timer is owned here and always
     * cleared; the losing store promise keeps the race's handlers,
     * so a late settlement can never surface as an orphan rejection.
     */
    async runPairingWindowWrite(savePairingWindow, store, snapshot) {
        let timer;
        try {
            await Promise.race([
                Promise.resolve().then(() => savePairingWindow.call(store, snapshot)),
                new Promise((_resolve, reject) => {
                    timer = setTimeout(() => {
                        reject(new errors_js_1.SessionError('creds-save-timeout', `the credential store did not answer "savePairingWindow" within ${this.credsLoadTimeoutMs}ms`, { operation: 'savePairingWindow', timeoutMs: this.credsLoadTimeoutMs }));
                    }, this.credsLoadTimeoutMs);
                    timer.unref?.();
                })
            ]);
        }
        finally {
            if (timer !== undefined) {
                clearTimeout(timer);
            }
        }
    }
    /**
     * Count one pre-attempt connect cycle (a loadCredsOnce failure —
     * HB-567) against the pairing attempt budget: walk the machine to
     * `connecting` along its legal edges, then dispatch attempt-failed.
     * Returns true when the budget is spent, including the case where
     * the walk itself is refused because the budget was already spent.
     */
    consumePreAttemptFailure() {
        try {
            this.moveToConnecting();
        }
        catch (err) {
            if (err instanceof errors_js_1.SessionError && err.code === 'session/attempts-exhausted') {
                if (this.machine.can('attempts-exhausted')) {
                    try {
                        this.transition('attempts-exhausted');
                    }
                    catch {
                        // Already failed or closed; the exhausted state stands.
                    }
                }
                return true;
            }
            // The machine was moved by the close path; a failed load
            // must not mask the real error or invent a budget charge.
            return false;
        }
        try {
            return this.transition('attempt-failed').attemptsExhausted;
        }
        catch {
            // The machine may already have been moved by the close path.
            return false;
        }
    }
    moveToConnecting() {
        // Walk the machine to `connecting` along legal edges only:
        // idle -begin-> connecting; failed -retry-> recovering -retry->
        // connecting (spec Bagian 5); recovering -retry-> connecting.
        // A registered machine stays registered — reconnect re-opens the
        // transport underneath an acknowledged session.
        for (let guard = 0; guard < 4; guard++) {
            switch (this.machine.state) {
                case 'connecting':
                case 'handshake':
                case 'registered':
                case 'awaiting-scan':
                case 'awaiting-code':
                case 'validating':
                    return;
                case 'idle':
                    this.transition('begin');
                    break;
                case 'failed':
                case 'recovering':
                    this.transition('retry');
                    break;
                case 'closed':
                    throw new errors_js_1.SessionError('client-closed', 'the pairing machine is closed');
            }
        }
    }
    /**
     * The payload options for the next handshake: the caller's options
     * with the wire application version resolved (auto-catch, HB-715
     * addendum). A host pin in payloadOptions.appVersion wins and skips
     * resolution entirely. Resolution is cached per client instance
     * and can never throw: the resolver degrades to the bundled floor.
     */
    async resolvePayloadOptions() {
        if (this.payloadOptions.appVersion !== undefined) {
            return this.payloadOptions;
        }
        const memo = (this.versionResolution ??= this.versionResolver.resolve().then((version) => ({
            ...this.payloadOptions,
            appVersion: {
                primary: version[0] ?? wa_version_js_1.BUNDLED_WA_VERSION[0] ?? 0,
                secondary: version[1] ?? wa_version_js_1.BUNDLED_WA_VERSION[1] ?? 0,
                tertiary: version[2] ?? wa_version_js_1.BUNDLED_WA_VERSION[2] ?? 0
            }
        })));
        // The resolution budget is the SMALLER of the credential-store
        // budget and the connect budget: every later handshake phase
        // (transport connect, bundle build, server-hello wait) is
        // bounded by connectTimeoutMs, so a version fetch allowed to
        // run for the full credential-store budget made a host's
        // explicit short connectTimeoutMs meaningless — connect()
        // sat in resolution for seconds before the first bounded
        // phase even started. Degrading to the bundled floor at the
        // connect budget keeps the phase discipline uniform.
        const budgetMs = Math.min(this.credsLoadTimeoutMs, this.connectTimeoutMs ?? this.credsLoadTimeoutMs);
        try {
            // A host fetchLatestVersion that never settles must not
            // park the handshake forever (HB-748): the resolution races
            // the budget above, and a timeout degrades to
            // the bundled floor exactly like a failed fetch — the
            // documented "resolution can never fail the connect"
            // contract. The memo is dropped so the next attempt
            // re-resolves instead of re-joining the wedged promise.
            return await this.raceWithBound(memo, budgetMs, new errors_js_1.SessionError('version-resolve-timeout', `resolving the latest wire version did not settle within ${budgetMs}ms`));
        }
        catch {
            if (this.versionResolution === memo) {
                this.versionResolution = undefined;
            }
            return {
                ...this.payloadOptions,
                appVersion: {
                    primary: wa_version_js_1.BUNDLED_WA_VERSION[0] ?? 0,
                    secondary: wa_version_js_1.BUNDLED_WA_VERSION[1] ?? 0,
                    tertiary: wa_version_js_1.BUNDLED_WA_VERSION[2] ?? 0
                }
            };
        }
    }
    async runHandshake(transport) {
        const creds = this.currentCreds;
        if (!creds) {
            throw new errors_js_1.SessionError('no-credentials', 'credentials were not loaded before the handshake');
        }
        const payloadOptions = await this.resolvePayloadOptions();
        let registration;
        if (!creds.me) {
            // A registration payload carries the device pairing data,
            // built from the account's current signed pre-key (HB-715).
            // Without the bundle there is no valid registration payload,
            // so a provider failure here fails the handshake loudly.
            // An injected provider whose bundle never settles is raced
            // against the connect budget (HB-767): the default provider
            // bounds itself, an injected one must not park connect()
            // forever before the first flight is even sent. The call
            // goes through hostCall (HB-895 add. 1): evaluated as a
            // bare race argument, a provider that throws SYNCHRONOUSLY
            // escaped before the race was even constructed.
            const bundle = await this.raceWithBound(this.hostCall(() => this.signal.ownPreKeyBundle({ oneTimeCount: 0 }), 'prekey-bundle-failed', 'the signal provider failed to answer "ownPreKeyBundle"'), this.connectTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS, new errors_js_1.SessionError('prekey-bundle-timeout', `the signal provider did not answer "ownPreKeyBundle" within ${this.connectTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS}ms`));
            // HB-895 add. 5: hostCall + the race only guard how the
            // provider call ENDS (sync throw / timeout) — a provider
            // that RESOLVES with a malformed bundle passed both and
            // the deref below threw a raw TypeError out of
            // runHandshake. Validate the resolved shape before use.
            assertOwnPreKeyBundleShape(bundle);
            registration = {
                signedPreKey: {
                    keyId: bundle.signedPreKey.keyId,
                    publicKey: bundle.signedPreKey.keyPair.publicKey,
                    signature: bundle.signedPreKey.signature
                }
            };
        }
        const intro = (0, noise_js_1.buildStreamIntro)(this.routingInfo);
        const initiator = new noise_js_1.NoiseInitiator({
            identity: creds.noiseKey,
            // The authenticated prologue is ALWAYS the bare 4-byte stream
            // header (HB-716): the routing prefix is wire framing only and
            // never enters the handshake hash. Authenticating the routed
            // intro instead made every routed handshake fail its MAC.
            prologue: (0, noise_js_1.copyStreamHeader)(),
            clientPayload: (0, payload_js_1.composeClientPayload)(creds, payloadOptions, registration),
            ...(this.certRootPublicKey !== undefined ? { certRootPublicKey: this.certRootPublicKey } : {}),
            ...(this.certRootSerial !== undefined ? { certRootSerial: this.certRootSerial } : {}),
            ...(this.certNowSeconds !== undefined ? { certNowSeconds: this.certNowSeconds } : {})
        });
        // HB-898 add. 1: the awaits above (version resolution, the
        // bundle race) are close windows too — a drop that landed in
        // one of them detached the transport before the first flight
        // was even built, and the sends below must not be attempted
        // on it.
        this.assertTransportAttached(transport);
        const hello = initiator.clientHello();
        const firstFlight = new Uint8Array(intro.length + 3 + hello.length);
        firstFlight.set(intro, 0);
        firstFlight.set((0, noise_js_1.frameMessage)(hello), intro.length);
        this.sendHandshakeFrame(transport, firstFlight);
        const serverHello = await this.waitForFrame();
        const finish = initiator.acceptServerHello(serverHello);
        this.sendHandshakeFrame(transport, (0, noise_js_1.frameMessage)(finish));
        this.cipher = initiator.transport();
        // Frames that arrived in the same chunk as the server hello are
        // transport frames now that the cipher exists.
        const early = this.earlyFrames;
        this.earlyFrames = [];
        this.earlyFramesBytes = 0;
        let earlyFailed = false;
        for (const frame of early) {
            if (!this.onEncryptedFrame(frame)) {
                earlyFailed = true;
                // HB-813 addendum 1: stop at the first failed frame,
                // exactly like onTransportData — the remaining frames
                // belong to the same dead cipher, and each one would
                // call transport.close() again (one close, and on a
                // real transport one listener + force-timer, per
                // garbage frame).
                break;
            }
        }
        // An early frame that failed to decrypt or decode means this
        // handshake completed over a broken session: the frame handler
        // already flagged a failure close, but the handshake itself
        // must fail too — otherwise doConnect would mark the session
        // open and registered on top of a transport that is closing
        // (HB-535). Throwing here routes the attempt through
        // doConnect's attempt-failed + reconnect path. This check
        // runs FIRST: a failed frame's teardown also detaches the
        // transport, and the frame failure — not the detachment —
        // is the error this attempt must report.
        if (earlyFailed || this.failureClose) {
            throw new errors_js_1.SessionError('handshake-frame-failed', 'an encrypted frame received during the handshake could not be processed');
        }
        // HB-898 add. 2: a stanza handler that closed the transport
        // synchronously while routing the LAST early frame detached
        // it mid-loop — the frame itself was valid, so neither
        // earlyFailed nor failureClose is set, and without this
        // re-check doConnect would mark the session open over no
        // transport at all (a zombie-open session no reconnect is
        // scheduled for). Mirror of the asserts after connect() and
        // inside sendHandshakeFrame.
        this.assertTransportAttached(transport);
    }
    /**
     * Send one handshake flight with structured failure and a
     * liveness re-check (HB-895 add. 2 + HB-898): unlike the race
     * sites, send() here was never raced at all, so a synchronous
     * throw from a host transport escaped runHandshake as a raw
     * error with no `code` — the default transport throws
     * TransportError, a hand-rolled one may throw anything. And a
     * close the transport reports synchronously from inside send()
     * (a legal close style) runs onTransportClosed mid-flight:
     * the attachment assert after the send is what stops the
     * handshake from carrying on over the detached transport.
     */
    sendHandshakeFrame(transport, frame) {
        try {
            transport.send(frame);
        }
        catch (err) {
            if (err instanceof errors_js_1.KernelError) {
                throw err;
            }
            throw new errors_js_1.SessionError('handshake-send-failed', `the transport threw while sending a handshake frame: ${err instanceof Error ? err.message : String(err)}`);
        }
        this.assertTransportAttached(transport);
    }
    waitForFrame() {
        if (this.ended) {
            // No waiter, no timer: a handshake that starts after end()
            // must fail at once instead of arming a timeout end() has
            // already passed and can never clear.
            return Promise.reject(new errors_js_1.SessionError('client-closed', 'the client was closed before the handshake'));
        }
        // A frame that arrived before the waiter was armed is already
        // the server hello (HB-706): a transport that answers
        // synchronously inside send() delivers it into earlyFrames
        // before runHandshake reaches this call, and waiting for a
        // NEXT frame would park the handshake until its timeout on a
        // server that answered instantly. Buffered frames are consumed
        // in arrival order, ahead of any newly arriving frame.
        const buffered = this.earlyFrames.shift();
        if (buffered !== undefined) {
            this.earlyFramesBytes -= buffered.byteLength;
            return Promise.resolve(buffered);
        }
        const timeoutMs = this.connectTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.frameWaiter = undefined;
                reject(new errors_js_1.SessionError('handshake-timeout', `no server hello arrived within ${timeoutMs}ms`));
            }, timeoutMs);
            this.frameWaiter = { resolve, reject, timer };
        });
    }
    rejectFrameWaiter(error) {
        if (this.frameWaiter) {
            clearTimeout(this.frameWaiter.timer);
            const waiter = this.frameWaiter;
            this.frameWaiter = undefined;
            waiter.reject(error);
        }
    }
    /**
     * The reassembler carries the partial-frame deadline (HB-527
     * add.1): its expiry callback lands here so a stream wedged on an
     * incomplete frame is torn down even when no further chunk ever
     * arrives to push.
     */
    createReassembler() {
        return new noise_js_1.FrameReassembler({
            onPartialFrameTimeout: (error) => this.onPartialFrameTimeout(error),
            ...(this.partialFrameTimeoutMs !== undefined ? { partialFrameTimeoutMs: this.partialFrameTimeoutMs } : {})
        });
    }
    onPartialFrameTimeout(error) {
        // Mirror the fatal framing failure in onTransportData: reject
        // any waiter, flag a failure close (not a clean shutdown) and
        // drop the transport so the close path runs the recovery
        // semantics instead of early-returning as if end() was called.
        this.rejectFrameWaiter(error);
        this.failureClose = true;
        const transport = this.transport;
        if (transport) {
            this.closeTransportQuietly(transport);
        }
    }
    /**
     * Tell the transport whether a partial frame is pending so its own
     * stall deadline (which pongs cannot mask) tracks the reassembler.
     * Transports without the hook (test doubles, future transports)
     * are simply skipped — the reassembler deadline above still
     * bounds the wedge on its own.
     */
    syncPartialFrameSignal() {
        try {
            const candidate = this.transport;
            if (candidate && typeof candidate.notePartialFramePending === 'function') {
                const result = candidate.notePartialFramePending.call(candidate, this.reassembler.partialTimeoutPending);
                if (result !== null && (typeof result === 'object' || typeof result === 'function')) {
                    const then = result.then;
                    if (typeof then === 'function') {
                        void Promise.resolve(result).catch(() => { });
                    }
                }
            }
        }
        catch {
            // The hook is advisory (HB-895 add. 7): a throwing getter
            // or hook must not cancel the failure close that follows
            // it, nor drop a valid frame before decryption. The
            // reassembler deadline still bounds the wedge.
        }
    }
    onTransportData(transport, data) {
        // HB-899 add. 2: data from a transport that is no longer the
        // attached one is a ghost — its handler survived a detach
        // whose unsubscribe was a no-op AND a dispose that did not
        // clear it. Feeding it into the live session's reassembler
        // let one garbage chunk from the dead transport reset the
        // reassembler and close the LIVE transport. The close path
        // has carried this identity guard since add. 1; the data
        // path now carries the same one (the HB-571 pattern).
        if (transport !== this.transport) {
            return;
        }
        // HB-1023: any inbound data on the attached transport is
        // liveness evidence for the keepalive check.
        this.lastInboundAt = Date.now();
        let frames;
        try {
            frames = this.reassembler.push(data);
        }
        catch (err) {
            this.rejectFrameWaiter(err instanceof Error ? err : new errors_js_1.SessionError('frame-error', 'incoming framing failed'));
            // A framing failure is fatal, exactly like a decrypt failure
            // below: the reassembler holds a wedged header, so drop it
            // and close the transport. The close is a failure close, not
            // a clean shutdown — flag it so the close path runs the
            // recovery semantics instead of early-returning as if the
            // host had called end() (HB-525).
            try {
                this.reassembler.reset();
            }
            catch {
                // Already disposed by end(); the failure close below stands.
            }
            this.syncPartialFrameSignal();
            this.failureClose = true;
            const transport = this.transport;
            if (transport) {
                this.closeTransportQuietly(transport);
            }
            return;
        }
        this.syncPartialFrameSignal();
        for (const frame of frames) {
            if (!this.cipher) {
                if (this.frameWaiter) {
                    const waiter = this.frameWaiter;
                    this.frameWaiter = undefined;
                    clearTimeout(waiter.timer);
                    waiter.resolve(frame);
                }
                else if (this.earlyFrames.length < EARLY_FRAME_LIMIT &&
                    this.earlyFramesBytes + frame.byteLength <= EARLY_FRAME_MAX_BYTES) {
                    this.earlyFrames.push(frame);
                    this.earlyFramesBytes += frame.byteLength;
                }
                continue;
            }
            if (!this.onEncryptedFrame(frame)) {
                // The frame failed to decrypt and the transport is
                // being closed (HB-813): the remaining frames in this
                // chunk belong to the same dead cipher, and each one
                // would call transport.close() again — one close (and
                // on a real transport, one listener + force-timer)
                // per garbage frame. Stop the chunk here; the
                // handshake's early-frame loop stops the same way
                // (HB-813 addendum 1).
                break;
            }
        }
    }
    /** Returns true when the frame decrypted, decoded and was routed; false when it failed and the session is being torn down. */
    onEncryptedFrame(frame) {
        if (!this.cipher) {
            return false;
        }
        let node;
        try {
            node = (0, index_js_1.decodeNode)(this.cipher.decrypt(frame));
        }
        catch {
            // A frame that does not decrypt or decode is a broken session,
            // not a stanza: closing the transport lets the close path run
            // the recovery/reconnect semantics instead of guessing here.
            // Flag the close as a failure close — close() marks it
            // expected, and without the flag the close path would
            // early-return as if the host had called end() (HB-525).
            // HB-813 add. 2: only the FIRST failure close is issued —
            // the in-chunk break (HB-813) cannot stop the NEXT chunk,
            // and every further garbage frame used to arm another
            // close() (another listener + force-timer on a real
            // transport) while the first close was still in flight.
            const closeAlreadyArmed = this.failureClose;
            this.failureClose = true;
            const transport = this.transport;
            if (transport && !closeAlreadyArmed) {
                this.closeTransportQuietly(transport);
            }
            return false;
        }
        this.routeNode(node);
        return true;
    }
    routeNode(node) {
        if (node.tag === 'iq') {
            const id = node.attrs?.id;
            if (id && this.pendingIds.has(id)) {
                const entry = this.pending.get(id);
                // HB-650 / SCAN-I2: an id match alone does not bind a
                // response to its query — the pending table lives here
                // (services/iq.ts keeps none), so the binding lives here
                // too. The registration stores the query's addressee,
                // namespace and stanza type, and a stanza settles the
                // query only when every attribute it carries agrees:
                // a different `from` than the query's `to`, a different
                // `xmlns` than the query's, or a stanza type that is
                // neither a response type ('result' | 'error') nor the
                // query's own type (the echo shape the wire rigs use)
                // all disqualify it, however well it guesses the id.
                // A disqualified stanza falls through to the stanza
                // handlers like any unowned stanza, and the query stays
                // pending for its real response (or its timeout).
                const from = node.attrs?.from;
                // HB-1029: the bare server JID decodes inbound as
                // '@s.whatsapp.net' while callers may address the
                // query to 's.whatsapp.net' — the same addressee in
                // two spellings. Compare with the leading '@'
                // stripped on both sides so a real response is not
                // disqualified by spelling (field capture
                // 2026-12-11: every housekeeping result arrived and
                // every query still timed out).
                const bare = (value) => (value.startsWith('@') ? value.slice(1) : value);
                const fromBound = !entry ||
                    entry.to === undefined ||
                    typeof from !== 'string' ||
                    from.length === 0 ||
                    bare(from) === bare(entry.to);
                const respXmlns = node.attrs?.xmlns;
                const xmlnsBound = !entry ||
                    entry.xmlns === undefined ||
                    typeof respXmlns !== 'string' ||
                    respXmlns.length === 0 ||
                    respXmlns === entry.xmlns;
                const respType = node.attrs?.type;
                const typeBound = !entry ||
                    entry.queryType === undefined ||
                    typeof respType !== 'string' ||
                    respType.length === 0 ||
                    respType === 'result' ||
                    respType === 'error' ||
                    respType === entry.queryType;
                const bound = fromBound && xmlnsBound && typeBound;
                if (entry && bound) {
                    this.dropPending(id);
                    clearTimeout(entry.timer);
                    entry.resolve(node);
                    return;
                }
                if (entry) {
                    // Binding mismatch: not this query's response.
                    // Fall through to the stanza handlers below.
                }
                // No live entry behind a gated id: the id is stale (its
                // query was evicted or otherwise dropped). Fall through
                // to the stanza handlers instead of swallowing the
                // response — the gate must never eat a stanza nobody
                // owns.
            }
        }
        const ackable = node.tag === 'message' || node.tag === 'notification' || node.tag === 'receipt';
        const handlerSettlements = [];
        const handlers = this.nodeHandlers.get(node.tag);
        if (handlers) {
            for (const handler of [...handlers]) {
                try {
                    const result = handler(node);
                    if (result !== null && (typeof result === 'object' || typeof result === 'function')) {
                        const then = result.then;
                        if (typeof then === 'function') {
                            // An async handler is legal for a void type;
                            // its rejection must not orphan (HB-676 add. 25).
                            const settled = Promise.resolve(result).catch(() => { });
                            if (ackable) {
                                handlerSettlements.push(settled);
                            }
                        }
                    }
                }
                catch {
                    // A throwing stanza handler must not break the receive loop.
                }
            }
        }
        // HB-1035 addendum 1: ack after the stanza handlers ran, so a
        // host handler never sees its stanza acked before it processed
        // it. Call is excluded (the call service acks its own).
        // Addendum 2: "ran" includes async handlers settling — the ack
        // waits for every handler promise, bounded by
        // ACK_SETTLE_BOUND_MS so a handler that never settles cannot
        // strand the ack; past the bound the ack goes out as a
        // transport receipt. Synchronous handlers keep the immediate
        // ack. Exactly one ack either way.
        if (ackable) {
            if (handlerSettlements.length === 0) {
                this.sendStanzaAck(node);
            }
            else {
                let acked = false;
                const ackOnce = () => {
                    if (!acked) {
                        acked = true;
                        this.sendStanzaAck(node);
                    }
                };
                const bound = setTimeout(ackOnce, ACK_SETTLE_BOUND_MS);
                bound.unref?.();
                void Promise.allSettled(handlerSettlements).then(() => {
                    clearTimeout(bound);
                    ackOnce();
                });
            }
        }
    }
    onTransportClosed(transport, rawInfo) {
        // Normalise the close info at the door (HB-895 add. 6): a
        // host transport reporting null, a non-object, or an object
        // whose getters throw must not raise a raw TypeError before
        // the close path runs — an unreadable close is unexpected.
        let info;
        try {
            if (rawInfo === null || typeof rawInfo !== 'object') {
                info = { unexpected: true };
            }
            else {
                const unexpected = rawInfo.unexpected;
                const code = rawInfo.code;
                const reason = rawInfo.reason;
                info = {
                    unexpected: typeof unexpected === 'boolean' ? unexpected : true,
                    ...(typeof code === 'number' && Number.isFinite(code) ? { code } : {}),
                    ...(typeof reason === 'string' ? { reason } : {})
                };
            }
        }
        catch {
            info = { unexpected: true };
        }
        // HB-899 addendum 1: a close from a transport that is not the
        // one currently attached is a ghost — its handler survived a
        // detach whose unsubscribe was missing (a host transport that
        // forgot to return one, HB-899) or a dispose that did not
        // clear it. Running the close path for it would tear down
        // the LIVE session built on the replacement transport:
        // isOpen, cipher, the live transport itself, and the
        // machine state. Only the attached transport may drive
        // this path; a ghost close changes nothing — not even the
        // version memo, which belongs to the live session (HB-721
        // add. 1 + add. 2 clear it on a drop of the CURRENT
        // transport). The same stale-event guard one level down,
        // in WsTransport, is HB-571. This relies on the fresh
        // transport per attempt the client already assumes (a
        // released transport is never reused — see the dispose
        // note below), so identity is the generation.
        if (transport !== this.transport) {
            return;
        }
        const wasOpen = this.isOpen;
        // HB-721 add. 1 + add. 2: ANY transport drop clears the
        // version memo. A registered session's reconnect must
        // re-resolve the wire version — the memo from the first
        // connect would otherwise pin the client to a stale version
        // for its whole process life, wedging it when the server
        // raises the version mid-life (the HB-718 shape, add. 1).
        // An unregistered pairing client must not stay pinned
        // either (add. 2): its only other escape was resetPairing(),
        // which costs a whole pairing cycle to fix a version pin.
        this.versionResolution = undefined;
        // A close the failure sites requested is unexpected even though
        // the transport reports it as expected (close() marks it so);
        // only a close the host asked for via end() counts as clean.
        const failureClose = this.failureClose;
        this.failureClose = false;
        // HB-1026: a server verdict (failure/stream:error/QR
        // exhaustion) carries its structured code/reason into the
        // close announcement, overriding the bare transport info.
        const serverClose = this.pendingServerClose;
        this.pendingServerClose = undefined;
        if (serverClose) {
            info = { unexpected: true, code: serverClose.code, reason: serverClose.reason };
        }
        this.sendPoisoned = false;
        const unexpected = info.unexpected || failureClose;
        this.isOpen = false;
        // HB-1023: the keepalive belongs to the connection that
        // just died; the next open starts a fresh one.
        this.stopKeepAlive();
        this.stopQrChain();
        this.cipher = undefined;
        const released = this.transport;
        this.detachTransport();
        if (released) {
            // The client builds a fresh transport per attempt through
            // the factory, so a released transport is never reused —
            // but without a dispose it stays alive on its own timers
            // (a transport-level reconnect would reopen a socket no
            // handler listens to: one ghost per drop, HB-692). Dispose
            // is idempotent, so this is safe alongside the dispose
            // calls in end() and cleanupFailedAttempt(). It is NOT
            // guaranteed non-throwing, though (HB-812): a host
            // dispose that throws must not abort the rest of this
            // close path — the frame waiter, the 'close' event, the
            // pending-send settlement and the reconnect scheduling
            // below are all still owed. Guarded exactly as in end().
            if (typeof released.dispose === 'function') {
                try {
                    released.dispose();
                }
                catch {
                    // The close path continues; see the note above.
                }
            }
        }
        this.rejectFrameWaiter(new errors_js_1.SessionError('transport-closed', 'the transport closed during the handshake'));
        // HB-525 add. 2: a close that lands after end() began belongs
        // to the shutdown, and performEnd emits its own single clean
        // 'close' when it finishes. Emitting here too would report
        // the host's own clean end() twice — the first time as
        // `unexpected: true`, an alarm over a drop the host itself
        // requested, delivered before end() even resolves.
        // Everything else in this path still runs (the memo clear
        // above, the detach and dispose, the frame-waiter and
        // pending-send settlement below): only the duplicate
        // announcement is suppressed. The recovery gate further
        // down already keys on `ended` (add. 1); the emit now does
        // too.
        if (!this.ended) {
            this.events.emit('close', {
                unexpected,
                ...(info.code !== undefined ? { code: info.code } : {}),
                ...(info.reason !== undefined ? { reason: info.reason } : {})
            });
        }
        // A tracked send can never complete once its transport is gone,
        // expected close or not: settle every one of them here (HB-526).
        this.rejectAllPendingSends(new errors_js_1.SessionError('transport-closed', 'the transport closed with tracked sends still pending'));
        // HB-525 addendum 1: only end() gates the recovery below.
        // An expected close that did NOT come from end() — the host
        // closed the transport directly, or a custom transport maps
        // a clean close to expected — is still a dead session:
        // pending queries must be rejected and recovery scheduled,
        // not left hanging until their timeouts on a session the
        // machine still calls registered.
        if (this.ended) {
            return;
        }
        this.rejectAllPending(new errors_js_1.SessionError('transport-closed', 'the transport closed with queries still pending'));
        if (wasOpen) {
            // Spec pairing Bagian 5/9: losing the transport mid-validation
            // or mid-challenge enters recovering — and so does losing it
            // while registered. A registered session whose transport is
            // gone is NOT open: it must not keep reporting `registered`
            // while the reconnect (which re-resolves the wire version
            // and re-handshakes, HB-721 add. 1) is still in flight, or
            // state() would claim a session that query() refuses as
            // not-open. The drop itself spends one attempt for a
            // registered session (HB-721 add. 4 — a successful
            // reconnect used to refund the cycle entirely, so a peer
            // dropping every post-handshake connection looped
            // forever), and a failed reconnect is charged again by
            // doConnect's attempt-failed dispatch, so the loop still
            // burns the 5-per-window budget and reaches `failed`
            // instead of running forever; when the budget is spent,
            // transition() has already driven the machine to failed and
            // the scheduling below stays off.
            if (this.machine.state === 'awaiting-scan' ||
                this.machine.state === 'awaiting-code' ||
                this.machine.state === 'validating' ||
                this.machine.state === 'registered') {
                try {
                    this.transition('transport-lost');
                }
                catch {
                    // state already moved; recovery scheduling below stands
                }
            }
            if (this.reconnectEnabled && this.machine.state !== 'failed') {
                this.events.emit('connection', { state: 'reconnecting' });
                this.reconnectTimer.schedule();
            }
            else {
                this.events.emit('connection', { state: 'closed', reason: info.reason ?? 'transport closed' });
            }
        }
    }
    cleanupFailedAttempt() {
        this.isOpen = false;
        this.stopKeepAlive();
        this.stopQrChain();
        this.pendingServerClose = undefined;
        this.cipher = undefined;
        // HB-721 add. 3: a failed attempt must not keep the version
        // memo. onTransportClosed clears it on every drop, but a
        // handshake failure WITHOUT a close (a silent server, a
        // malformed hello) never runs that path — and this cleanup
        // detaches the transport BEFORE closing it, so the close
        // the cleanup itself provokes cannot reach the handler
        // either. Left standing, the stale memo pins every retry of
        // this client to the version resolved for the failed
        // attempt, defeating the runtime auto-catch.
        this.versionResolution = undefined;
        this.rejectFrameWaiter(new errors_js_1.SessionError('connect-failed', 'the connection attempt failed'));
        this.rejectAllPendingSends(new errors_js_1.SessionError('transport-closed', 'the connection attempt failed with tracked sends still pending'));
        const transport = this.transport;
        this.detachTransport();
        if (transport) {
            // HB-797: cleanup runs inside doConnect's catch, so a throw
            // here would abort the attempt-failed path itself and wedge
            // the machine in `connecting`. The factory result is
            // shape-validated before it is stored, but teardown still
            // guards every call: a close()/dispose() that is missing or
            // throws is swallowed — the attempt is already failing and
            // nothing further may surface from its cleanup.
            if (typeof transport.close === 'function') {
                try {
                    void transport.close().catch(() => {
                        // already failing; nothing further to surface
                    });
                }
                catch {
                    // close() threw synchronously; nothing further to surface
                }
            }
            if (typeof transport.dispose === 'function') {
                try {
                    transport.dispose();
                }
                catch {
                    // already failing; nothing further to surface
                }
            }
        }
    }
    detachTransport() {
        const offs = this.transportOffs;
        // Clear the slots BEFORE invoking the unsubscribes (HB-899):
        // a host transport that forgot to RETURN its unsubscribe
        // stored `undefined` here, and one whose unsubscribe throws
        // must not abort the teardown that owns this call — the
        // shape check cannot validate return values without calling
        // them, so detach trusts nothing it stored. performEnd,
        // onTransportClosed and cleanupFailedAttempt all continue
        // past this point (the bounded close, the 'close' event,
        // reconnect scheduling); a wedged slot list would also
        // re-throw on every later detach.
        this.transportOffs = [];
        this.transport = undefined;
        for (const off of offs) {
            if (typeof off !== 'function') {
                continue;
            }
            try {
                off();
            }
            catch {
                // Teardown continues; see the note above.
            }
        }
    }
    dropPending(id) {
        const entry = this.pending.get(id);
        if (entry) {
            clearTimeout(entry.timer);
        }
        this.pending.delete(id);
        this.pendingIds.delete(id);
    }
    rejectAllPending(error) {
        for (const id of [...this.pendingIds]) {
            const entry = this.pending.get(id);
            this.dropPending(id);
            entry?.reject(error);
        }
    }
    rejectAllPendingSends(error) {
        if (this.pendingSends.size === 0) {
            return;
        }
        const pending = [...this.pendingSends];
        this.pendingSends.clear();
        for (const reject of pending) {
            try {
                reject(error);
            }
            catch {
                // A reject callback cannot throw, but one bad entry must
                // never starve the remaining sends of their settlement.
            }
        }
    }
}
const pairOf = (pair) => {
    return { public: pair.publicKey, private: pair.privateKey };
};
/**
 * Translate credentials into the signal provider's seed shape
 * (HB-733): creds hold the identity public key as 32 raw bytes,
 * the signal store holds the 33-byte 0x05-prefixed form.
 */
const signalSeedOf = (creds) => {
    const publicKey = new Uint8Array(33);
    publicKey[0] = 0x05;
    publicKey.set(creds.identityKey.publicKey, 1);
    return {
        identity: { publicKey, privateKey: new Uint8Array(creds.identityKey.privateKey) },
        registrationId: creds.registrationId
    };
};
/** Create a client facade. See ClientOptions for the wiring knobs. */
const createClient = (options) => {
    return new ClientFacade(options);
};
exports.createClient = createClient;
//# sourceMappingURL=client.js.map