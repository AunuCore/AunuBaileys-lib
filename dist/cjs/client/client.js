"use strict";
// Client facade: wires transport -> Noise session -> pairing machine ->
// signal provider into one host-facing client, plus the SessionPort the
// domain services (L5) will build on.
//
// Pairing wire debt (recorded in spec/pairing-state-machine.md, "Hutang
// verifikasi"): the exact server stanzas that carry QR challenges and
// the pairing result are NOT yet verified, so this facade does not
// invent them. Instead it exposes an honest internal port —
// supplyChallenge() / completePairing() — which a future verified wire
// adapter (or a test rig) drives. The pairing-CODE channel is separate:
// it is implemented from recorded protocol facts in
// spec/catalog-fragments/p2-pairing.md (see PairingCodeManager), with
// the sub-shapes the record does not cover marked PARTIAL there.
Object.defineProperty(exports, "__esModule", { value: true });
exports.createClient = void 0;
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
const bounded_map_js_1 = require("../store/bounded-map.js");
const payload_js_1 = require("./payload.js");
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
    if (!stored ||
        typeof stored !== 'object' ||
        !stored.identityKey ||
        typeof stored.identityKey !== 'object' ||
        !stored.noiseKey ||
        typeof stored.noiseKey !== 'object') {
        throw new errors_js_1.SessionError('bad-credentials', 'credentials loaded from the store are missing the identityKey or noiseKey pair');
    }
    // HB-611 addendum: a stored creds set carrying provisional
    // pairing-code markers was mid-request when the process stopped.
    // The pending state itself is in-memory only, so the pairing
    // cannot resume after a restart — and its provisional `me` was
    // never acknowledged by the server. Drop that `me` together with
    // the markers (the allowlist below never carried them) so the
    // honest loaded state is unregistered and a fresh code can be
    // requested; a marker-free `me` is a real registration and loads
    // as one.
    const provisionalPairing = (0, pairing_code_js_1.hasProvisionalPairingMarkers)(stored);
    return (0, creds_js_1.normalizeCredentials)({
        identityKey: { public: stored.identityKey.publicKey, private: stored.identityKey.privateKey },
        noiseKey: { public: stored.noiseKey.publicKey, private: stored.noiseKey.privateKey },
        registrationId: stored.registrationId,
        ...(stored.me && !provisionalPairing ? { me: stored.me } : {}),
        ...(stored.advSecretKey !== undefined ? { advSecretKey: stored.advSecretKey } : {}),
        ...(stored.accountDetails !== undefined ? { accountDetails: stored.accountDetails } : {})
    });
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
const EARLY_FRAME_LIMIT = 64;
/** Server JID the pre-key iq namespace is addressed to (wire fact, same value the codec token table carries). */
const SERVER_JID = 's.whatsapp.net';
const DEFAULT_KEEP_ALIVE_MS = 25_000;
const MAX_KEEP_ALIVE_MS = 3_600_000;
/** Server-side one-time pre-key count at or above which no upload is needed (HB-528). */
const PREKEY_SUFFICIENT_COUNT = 30;
/** One-time pre-keys minted per replenishment upload (HB-528). */
const PREKEY_UPLOAD_COUNT = 30;
const DEFAULT_SIGNED_PREKEY_ROTATION_MS = 24 * 60 * 60 * 1000;
/** Largest delay a platform timer accepts without overflowing to ~1ms. */
const MAX_TIMER_MS = 2_147_483_647;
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
    const sanitized = sanitizeKeyId(value) & 0xff_ffff;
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
    return Math.min(Math.round(value), MAX_TIMER_MS);
};
const sanitizeFlushTimeout = (value) => {
    if (value === undefined || !Number.isFinite(value)) {
        return 5000;
    }
    return Math.min(30_000, Math.max(0, Math.round(value)));
};
const sanitizePositiveMs = (value) => {
    // Clamped to the 32-bit timer range (HB-542): an unclamped value above
    // MAX_TIMER_MS overflows Node's setTimeout to ~1ms, so a huge
    // connectTimeoutMs would abort the handshake almost immediately
    // instead of waiting. The keep-alive caller caps further to 1 hour.
    return value !== undefined && Number.isFinite(value) && value > 0
        ? Math.min(Math.round(value), MAX_TIMER_MS)
        : undefined;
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
    pairingMode;
    connectTimeoutMs;
    keepAliveIntervalMs;
    signedPreKeyRotationMs;
    prewarmDelayMs;
    flushTimeoutMs;
    pairingCodeTimeoutMs;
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
    reassembler = new noise_js_1.FrameReassembler();
    earlyFrames = [];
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
    connectInFlight;
    querySeq = 0;
    constructor(options) {
        if (!options || typeof options.url !== 'string' || options.url.length === 0) {
            throw new errors_js_1.ConfigError('bad-client-options', 'createClient requires a non-empty url');
        }
        this.url = options.url;
        this.credsStore = options.credsStore ?? new creds_js_1.MemoryCredsStore();
        this.initialCreds = options.initialCreds;
        this.signal = options.signalProvider ?? new index_js_2.EngineSignalProvider();
        this.transportFactory =
            options.transportFactory ??
                ((url) => new ws_transport_js_1.WsTransport({
                    url,
                    keepAliveMs: this.keepAliveIntervalMs,
                    ...(this.connectTimeoutMs !== undefined ? { connectTimeoutMs: this.connectTimeoutMs } : {})
                }));
        this.routingInfo = options.routingInfo;
        this.payloadOptions = options.payloadOptions ?? {};
        this.pairingMode = options.pairingMode ?? 'scan';
        this.connectTimeoutMs = sanitizePositiveMs(options.connectTimeoutMs);
        this.keepAliveIntervalMs = sanitizeKeepAliveMs(options.keepAliveIntervalMs);
        this.signedPreKeyRotationMs = sanitizeRotationMs(options.signedPreKeyRotationMs);
        this.prewarmDelayMs = sanitizePrewarmDelayMs(options.prewarmDelayMs);
        this.flushTimeoutMs = sanitizeFlushTimeout(options.flushTimeoutMs);
        this.reconnectEnabled = options.reconnect?.enabled ?? true;
        this.certRootPublicKey = options.certRootPublicKey;
        this.certRootSerial = options.certRootSerial;
        this.certNowSeconds = options.certNowSeconds;
        this.pairingCodeTimeoutMs = (0, pairing_code_js_1.sanitizePairingCodeTimeoutMs)(options.pairingCodeTimeoutMs);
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
            timeoutMs: this.pairingCodeTimeoutMs
        });
        // The companion handler lives on the stanza route: notifications
        // carrying a link_code_companion_reg node (and bare such nodes)
        // feed it; every other stanza passes through untouched.
        this.onNode('notification', (node) => {
            this.pairingCodeManager.handleLinkCodeNotification(node);
        });
        this.onNode('link_code_companion_reg', (node) => {
            this.pairingCodeManager.handleLinkCodeNotification(node);
        });
        this.reconnectTimer = new transport_js_1.ReconnectTimer(options.reconnect?.backoff ?? {}, () => {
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
        const bytes = (0, index_js_1.encodeNode)(node);
        this.transport.send((0, noise_js_1.frameMessage)(this.cipher.encrypt(bytes)));
    }
    async sendNodeTracked(node) {
        if (!this.isOpen || !this.cipher || !this.transport) {
            throw new errors_js_1.SessionError('not-open', `cannot send a stanza while the session is ${this.machine.state}`);
        }
        const transport = this.transport;
        const bytes = (0, noise_js_1.frameMessage)(this.cipher.encrypt((0, index_js_1.encodeNode)(node)));
        if (typeof transport.sendTracked !== 'function') {
            // Documented degradation: a transport without a tracked send
            // can only hand the frame to the socket synchronously, so
            // the promise resolves at handoff — exactly sendNode's
            // semantics — instead of pretending a confirmation exists.
            transport.send(bytes);
            return;
        }
        // The send is registered until its write settles: a transport
        // close (or end()) rejects it with 'session/transport-closed'
        // instead of letting the caller believe a dead socket took the
        // frame (HB-526). Settling removes the registration, so the set
        // only ever holds genuinely in-flight writes.
        await new Promise((resolve, reject) => {
            const rejectPending = (error) => {
                reject(error);
            };
            this.pendingSends.add(rejectPending);
            const settle = () => {
                this.pendingSends.delete(rejectPending);
            };
            let tracked;
            try {
                tracked = transport.sendTracked(bytes);
            }
            catch (err) {
                // A transport that throws synchronously instead of
                // rejecting still settles the send here: the registration
                // must leave the set, not linger until close/end.
                settle();
                reject(err instanceof Error ? err : new errors_js_1.SessionError('send-failed', 'the tracked send failed'));
                return;
            }
            if (!tracked || typeof tracked.then !== 'function') {
                // A transport that answers with a non-promise has not
                // confirmed anything: settle the registration and fail
                // with a structured error instead of crashing on the
                // missing .then and leaking the pending-send entry.
                settle();
                reject(new errors_js_1.SessionError('send-failed', 'the tracked send did not return a promise'));
                return;
            }
            tracked.then(() => {
                settle();
                resolve();
            }, (err) => {
                settle();
                reject(err instanceof Error ? err : new errors_js_1.SessionError('send-failed', 'the tracked send failed'));
            });
        });
    }
    query(node, timeoutMs = DEFAULT_QUERY_TIMEOUT_MS) {
        if (!this.isOpen || !this.cipher || !this.transport) {
            return Promise.reject(new errors_js_1.SessionError('not-open', `cannot query while the session is ${this.machine.state}`));
        }
        const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(MAX_QUERY_TIMEOUT_MS, Math.round(timeoutMs)) : DEFAULT_QUERY_TIMEOUT_MS;
        // An empty-string id can never be matched on the way back in
        // (routeNode only routes non-empty ids), so it counts as no id
        // at all and a generated one takes its place — registering the
        // empty id would strand the query until its timeout.
        const suppliedId = node.attrs?.id;
        const id = typeof suppliedId === 'string' && suppliedId.length > 0 ? suppliedId : `v3q-${++this.querySeq}`;
        if (this.pendingIds.has(id)) {
            return Promise.reject(new errors_js_1.SessionError('duplicate-query-id', `a query with id "${id}" is already pending`, { id }));
        }
        const outgoing = { ...node, attrs: { ...(node.attrs ?? {}), id } };
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.dropPending(id);
                reject(new errors_js_1.SessionError('query-timeout', `query "${id}" received no response within ${timeout}ms`, { id, timeoutMs: timeout }));
            }, timeout);
            this.pending.set(id, { resolve, reject, timer });
            this.pendingIds.add(id);
            try {
                this.sendNode(outgoing);
            }
            catch (err) {
                this.dropPending(id);
                clearTimeout(timer);
                reject(err instanceof Error ? err : new errors_js_1.SessionError('send-failed', 'query send failed'));
            }
        });
    }
    onNode(tag, handler) {
        let set = this.nodeHandlers.get(tag);
        if (!set) {
            set = new Set();
            this.nodeHandlers.set(tag, set);
        }
        set.add(handler);
        return () => {
            set.delete(handler);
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
        if (this.ended) {
            return;
        }
        this.ended = true;
        // A still-pending pairing-code request is cancelled with
        // snapshot rollback as part of shutdown (recorded semantics:
        // rollback on expiry, cancel, and end).
        await this.pairingCodeManager.dispose();
        this.reconnectTimer.stop();
        this.cancelScheduledPrewarm('client-ended');
        this.stopSignedPreKeyRotation();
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
            transport.dispose();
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
        if (!challenge || (challenge.kind !== 'qr' && challenge.kind !== 'code') || typeof challenge.value !== 'string' || challenge.value.length === 0) {
            throw new errors_js_1.SessionError('bad-challenge', 'a pairing challenge needs a kind (qr|code) and a non-empty value');
        }
        const expectedState = challenge.kind === 'qr' ? 'awaiting-scan' : 'awaiting-code';
        if (this.machine.state !== expectedState) {
            throw new errors_js_1.SessionError('bad-challenge-state', `a ${challenge.kind} challenge cannot be issued while pairing is ${this.machine.state}`, {
                state: this.machine.state,
                kind: challenge.kind
            });
        }
        // Spec Bagian 5: a (re-)issued challenge is a self-transition in
        // the awaiting state — the new challenge replaces the old one.
        this.transition('challenge-reissued');
        if (challenge.kind === 'qr') {
            this.events.emit('qr', {
                value: challenge.value,
                ...(challenge.expiresAt !== undefined ? { expiresAt: challenge.expiresAt } : {})
            });
        }
        else {
            this.events.emit('pairingCode', { code: challenge.value });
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
    }
    async completePairing(rawCreds) {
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
        if (state === 'awaiting-scan') {
            this.transition('scan-completed');
        }
        else if (state === 'awaiting-code') {
            this.transition('code-accepted');
        }
        const normalized = (0, creds_js_1.normalizeCredentials)(rawCreds);
        this.currentCreds = normalized;
        try {
            // Snapshot through the store boundary: the store contract is
            // atomic persistence; the 'creds' event below may only fire
            // after this resolves (spec pairing Bagian 8).
            await this.credsStore.save((0, creds_js_1.snapshotCredentials)(normalized));
        }
        catch (err) {
            // Write failed after the server accepted: keep the working
            // snapshot in memory, stay in validating, and let the caller
            // retry completePairing — success is never announced early.
            this.currentCreds = normalized;
            throw new errors_js_1.SessionError('creds-save-failed', `credentials could not be persisted: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (this.machine.state !== 'validating') {
            // end() (or another lifecycle step) moved the machine while
            // the store write was in flight: the credentials are saved,
            // but announcing them or registering on a closed client
            // would resurrect a session the host already shut down.
            throw new errors_js_1.SessionError('client-closed', 'the client was closed while pairing completed', { state: this.machine.state });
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
        return this.pairingCodeManager.requestPairingCode(phoneNumber, customCode);
    }
    cancelPairingCode() {
        return this.pairingCodeManager.cancelPairingCode();
    }
    resetPairing() {
        if (this.machine.state !== 'failed') {
            throw new errors_js_1.SessionError('pairing-not-failed', `pairing can only be reset from failed, not from ${this.machine.state}`, {
                state: this.machine.state
            });
        }
        this.transition('reset');
        // The timer may have been stopped on exhaustion; a reset must
        // re-arm it or the next window could never schedule a retry.
        this.reconnectTimer.reset();
    }
    // ---- pre-key replenishment (HB-528) -------------------------------------
    async rotateSignedPreKey() {
        await this.runPreKeyPass(async () => {
            try {
                const bundle = await this.signal.ownPreKeyBundle({ oneTimeCount: 0, rotateSignedPreKey: true });
                if (this.isOpen) {
                    await this.uploadPreKeyBundle(bundle);
                    this.events.emit('prekeys.upload', { status: 'uploaded', uploaded: bundle.preKeys.length });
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
    /** Registered-state entry point: start the rotation timer and kick one deduplicated replenishment pass. */
    onRegistered() {
        this.startSignedPreKeyRotation();
        void this.ensurePreKeyUpload().catch(() => {
            // ensurePreKeyUpload reports failures on the 'prekeys.upload'
            // event and never throws by design; this catch is the
            // no-orphan guarantee should that contract ever break.
        });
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
            const initial = await this.signal.ownPreKeyBundle({ oneTimeCount: 0 });
            const serverCount = await this.queryServerPreKeyCount();
            if (serverCount !== undefined && serverCount >= PREKEY_SUFFICIENT_COUNT && !initial.signedPreKeyChanged) {
                this.events.emit('prekeys.upload', { status: 'sufficient', serverCount });
                return;
            }
            const bundle = await this.signal.ownPreKeyBundle({ oneTimeCount: PREKEY_UPLOAD_COUNT });
            await this.uploadPreKeyBundle(bundle);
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
            const children = Array.isArray(reply.content) ? reply.content : [];
            const countNode = children.find((entry) => typeof entry === 'object' && entry !== null && entry.tag === 'count');
            const raw = countNode?.attrs?.value;
            if (typeof raw !== 'string' || raw.length === 0) {
                return undefined;
            }
            const parsed = Number(raw);
            return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
        }
        catch {
            return undefined;
        }
    }
    async uploadPreKeyBundle(bundle) {
        const registrationId = await this.signal.registrationId();
        const identity = await this.signal.identityKeyPair();
        // The bundle stanza shape below is v3-defined: the spec records
        // the replenishment requirement but not a verified upload wire
        // shape, so this layout is our own until the wire form is
        // verified and recorded in the spec.
        const node = {
            tag: 'iq',
            attrs: { to: SERVER_JID, type: 'set', xmlns: 'encrypt' },
            content: [
                {
                    tag: 'key',
                    attrs: {},
                    content: [
                        { tag: 'registration-id', attrs: {}, content: u32be(registrationId) },
                        { tag: 'identity', attrs: {}, content: identity.publicKey },
                        {
                            tag: 'skey',
                            attrs: {},
                            content: [
                                { tag: 'id', attrs: {}, content: u24be(bundle.signedPreKey.keyId) },
                                { tag: 'value', attrs: {}, content: bundle.signedPreKey.keyPair.publicKey },
                                { tag: 'signature', attrs: {}, content: bundle.signedPreKey.signature }
                            ]
                        },
                        {
                            tag: 'list',
                            attrs: {},
                            content: bundle.preKeys.map((key) => ({
                                tag: 'key',
                                attrs: {},
                                content: [
                                    { tag: 'id', attrs: {}, content: u24be(key.keyId) },
                                    { tag: 'value', attrs: {}, content: key.keyPair.publicKey }
                                ]
                            }))
                        }
                    ]
                }
            ]
        };
        await this.query(node);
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
            return this.connectInFlight;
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
    async doConnect(fromTimer) {
        // True until the machine has been walked to `connecting`: a
        // failure while this holds came from loadCredsOnce() — the store
        // load, the creds normalization boundary, or the pairing-window
        // restore — before any attempt started (HB-567).
        let preAttempt = true;
        try {
            await this.loadCredsOnce();
            this.events.emit('connection', { state: fromTimer ? 'reconnecting' : 'connecting' });
            this.moveToConnecting();
            preAttempt = false;
            const transport = this.transportFactory(this.url);
            this.transport = transport;
            this.failureClose = false;
            this.reassembler = new noise_js_1.FrameReassembler();
            this.earlyFrames = [];
            this.transportOffs = [
                transport.onData((data) => this.onTransportData(data)),
                transport.onClose((info) => this.onTransportClosed(info)),
                transport.onError(() => {
                    // Transport errors surface through the close path and the
                    // connect() rejection; no separate public channel exists.
                })
            ];
            await transport.connect();
            if (this.ended) {
                // end() ran while the transport was still connecting: it
                // already closed and disposed this transport, so the
                // attempt must die here — starting the handshake would
                // send frames on a shut-down client and park a frame
                // waiter (and its timer) that end() can no longer reach.
                throw new errors_js_1.SessionError('client-closed', 'the client was closed while the transport was connecting');
            }
            if (this.machine.state === 'connecting') {
                this.transition('transport-open');
            }
            await this.runHandshake(transport);
            this.isOpen = true;
            this.reconnectTimer.reset();
            if (this.machine.state === 'handshake') {
                if (this.currentCreds?.me && !(0, pairing_code_js_1.hasProvisionalPairingMarkers)(this.currentCreds)) {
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
            if (this.machine.state === 'registered') {
                this.onRegistered();
            }
        }
        catch (err) {
            this.cleanupFailedAttempt();
            let exhausted = false;
            if (this.machine.state === 'connecting' || this.machine.state === 'handshake') {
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
            this.credsLoaded = true;
            return;
        }
        const stored = await this.credsStore.load();
        if (stored) {
            // Store output passes the same single normalization point as
            // every other creds source (invariant B): a corrupt load is a
            // structured validation failure here, not a raw TypeError or
            // a misattributed handshake failure later.
            this.currentCreds = normalizeLoadedCreds(stored);
            await this.restorePairingWindow();
            this.credsLoaded = true;
            return;
        }
        // Fresh identity material for a first pairing. Nothing is saved
        // yet: unregistered creds only reach the store via completePairing.
        this.currentCreds = (0, creds_js_1.normalizeCredentials)({
            identityKey: pairOf((0, crypto_js_1.generateX25519KeyPair)()),
            noiseKey: pairOf((0, crypto_js_1.generateX25519KeyPair)()),
            registrationId: Math.floor(Math.random() * 16384)
        });
        await this.restorePairingWindow();
        this.credsLoaded = true;
    }
    /**
     * Restore the persisted pairing attempt window (spec Bagian 9/10),
     * when the creds store carries one: the budget is per creds identity
     * and computed from the stored timestamps, so a restart continues
     * the running window instead of re-arming a fresh budget.
     */
    async restorePairingWindow() {
        const store = this.credsStore;
        if (typeof store.loadPairingWindow !== 'function') {
            return;
        }
        const snapshot = await store.loadPairingWindow();
        if (snapshot) {
            this.machine.restoreAttemptWindow(snapshot);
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
        if (typeof store.savePairingWindow !== 'function') {
            return;
        }
        const snapshot = this.machine.snapshotAttemptWindow();
        void store.savePairingWindow(snapshot).catch(() => {
            // A store that cannot persist the window degrades the budget
            // to in-memory for this process; the transition stands.
        });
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
    async runHandshake(transport) {
        const creds = this.currentCreds;
        if (!creds) {
            throw new errors_js_1.SessionError('no-credentials', 'credentials were not loaded before the handshake');
        }
        const intro = (0, noise_js_1.buildStreamIntro)(this.routingInfo);
        const initiator = new noise_js_1.NoiseInitiator({
            identity: creds.noiseKey,
            prologue: intro,
            clientPayload: (0, payload_js_1.composeClientPayload)(creds, this.payloadOptions),
            ...(this.certRootPublicKey !== undefined ? { certRootPublicKey: this.certRootPublicKey } : {}),
            ...(this.certRootSerial !== undefined ? { certRootSerial: this.certRootSerial } : {}),
            ...(this.certNowSeconds !== undefined ? { certNowSeconds: this.certNowSeconds } : {})
        });
        const hello = initiator.clientHello();
        const firstFlight = new Uint8Array(intro.length + 3 + hello.length);
        firstFlight.set(intro, 0);
        firstFlight.set((0, noise_js_1.frameMessage)(hello), intro.length);
        transport.send(firstFlight);
        const serverHello = await this.waitForFrame();
        const finish = initiator.acceptServerHello(serverHello);
        transport.send((0, noise_js_1.frameMessage)(finish));
        this.cipher = initiator.transport();
        // Frames that arrived in the same chunk as the server hello are
        // transport frames now that the cipher exists.
        const early = this.earlyFrames;
        this.earlyFrames = [];
        let earlyFailed = false;
        for (const frame of early) {
            if (!this.onEncryptedFrame(frame)) {
                earlyFailed = true;
            }
        }
        // An early frame that failed to decrypt or decode means this
        // handshake completed over a broken session: the frame handler
        // already flagged a failure close, but the handshake itself
        // must fail too — otherwise doConnect would mark the session
        // open and registered on top of a transport that is closing
        // (HB-535). Throwing here routes the attempt through
        // doConnect's attempt-failed + reconnect path.
        if (earlyFailed || this.failureClose) {
            throw new errors_js_1.SessionError('handshake-frame-failed', 'an encrypted frame received during the handshake could not be processed');
        }
    }
    waitForFrame() {
        if (this.ended) {
            // No waiter, no timer: a handshake that starts after end()
            // must fail at once instead of arming a timeout end() has
            // already passed and can never clear.
            return Promise.reject(new errors_js_1.SessionError('client-closed', 'the client was closed before the handshake'));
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
    onTransportData(data) {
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
            this.reassembler.reset();
            this.failureClose = true;
            const transport = this.transport;
            if (transport) {
                void transport.close().catch(() => {
                    // the close handler owns the fallout
                });
            }
            return;
        }
        for (const frame of frames) {
            if (!this.cipher) {
                if (this.frameWaiter) {
                    const waiter = this.frameWaiter;
                    this.frameWaiter = undefined;
                    clearTimeout(waiter.timer);
                    waiter.resolve(frame);
                }
                else if (this.earlyFrames.length < EARLY_FRAME_LIMIT) {
                    this.earlyFrames.push(frame);
                }
                continue;
            }
            this.onEncryptedFrame(frame);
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
            this.failureClose = true;
            const transport = this.transport;
            if (transport) {
                void transport.close().catch(() => {
                    // the close handler owns the fallout
                });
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
                this.dropPending(id);
                if (entry) {
                    clearTimeout(entry.timer);
                    entry.resolve(node);
                    return;
                }
                // No live entry behind a gated id: the id is stale (its
                // query was evicted or otherwise dropped). Fall through
                // to the stanza handlers instead of swallowing the
                // response — the gate must never eat a stanza nobody
                // owns.
            }
        }
        const handlers = this.nodeHandlers.get(node.tag);
        if (handlers) {
            for (const handler of [...handlers]) {
                try {
                    handler(node);
                }
                catch {
                    // A throwing stanza handler must not break the receive loop.
                }
            }
        }
    }
    onTransportClosed(info) {
        const wasOpen = this.isOpen;
        // A close the failure sites requested is unexpected even though
        // the transport reports it as expected (close() marks it so);
        // only a close the host asked for via end() counts as clean.
        const failureClose = this.failureClose;
        this.failureClose = false;
        const unexpected = info.unexpected || failureClose;
        this.isOpen = false;
        this.cipher = undefined;
        this.detachTransport();
        this.rejectFrameWaiter(new errors_js_1.SessionError('transport-closed', 'the transport closed during the handshake'));
        this.events.emit('close', {
            unexpected,
            ...(info.code !== undefined ? { code: info.code } : {}),
            ...(info.reason !== undefined ? { reason: info.reason } : {})
        });
        // A tracked send can never complete once its transport is gone,
        // expected close or not: settle every one of them here (HB-526).
        this.rejectAllPendingSends(new errors_js_1.SessionError('transport-closed', 'the transport closed with tracked sends still pending'));
        if (this.ended || !unexpected) {
            return;
        }
        this.rejectAllPending(new errors_js_1.SessionError('transport-closed', 'the transport closed with queries still pending'));
        if (wasOpen) {
            // Spec pairing Bagian 5/9: losing the transport mid-validation
            // or mid-challenge enters recovering; a registered session
            // keeps its state and only the transport is rebuilt. The
            // machine counts each such post-open drop cycle as one
            // pairing attempt in the same window (Bagian 10), so a peer
            // that drops every post-handshake connection burns the
            // 5-per-window budget and the loop reaches `failed` instead
            // of running forever; when the budget is spent, transition()
            // has already driven the machine to failed and the
            // scheduling below stays off.
            if (this.machine.state === 'awaiting-scan' ||
                this.machine.state === 'awaiting-code' ||
                this.machine.state === 'validating') {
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
        this.cipher = undefined;
        this.rejectFrameWaiter(new errors_js_1.SessionError('connect-failed', 'the connection attempt failed'));
        this.rejectAllPendingSends(new errors_js_1.SessionError('transport-closed', 'the connection attempt failed with tracked sends still pending'));
        const transport = this.transport;
        this.detachTransport();
        if (transport) {
            void transport.close().catch(() => {
                // already failing; nothing further to surface
            });
            transport.dispose();
        }
    }
    detachTransport() {
        for (const off of this.transportOffs) {
            off();
        }
        this.transportOffs = [];
        this.transport = undefined;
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
/** Create a client facade. See ClientOptions for the wiring knobs. */
const createClient = (options) => {
    return new ClientFacade(options);
};
exports.createClient = createClient;
//# sourceMappingURL=client.js.map