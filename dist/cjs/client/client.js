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
exports.createClient = exports.ACK_DECLINED = void 0;
const node_crypto_1 = require("node:crypto");
const bus_js_1 = require("../bus/bus.js");
const identity_js_1 = require("../identity/identity.js");
const index_js_1 = require("../kernel/codec/index.js");
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const thenable_js_1 = require("../kernel/thenable.js");
const creds_js_1 = require("../kernel/session/creds.js");
const crypto_js_1 = require("../kernel/session/crypto.js");
const noise_js_1 = require("../kernel/session/noise.js");
const pairing_js_1 = require("../kernel/session/pairing.js");
const pairing_code_js_1 = require("../kernel/session/pairing-code.js");
const transport_js_1 = require("../kernel/transport/transport.js");
const ws_transport_js_1 = require("../kernel/transport/ws-transport.js");
const index_js_2 = require("../signal/index.js");
const appstate_js_1 = require("../services/appstate.js");
const chats_js_1 = require("../services/chats.js");
const media_js_1 = require("../services/media.js");
const interop_js_1 = require("../services/interop.js");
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
/** Local bound on the connect url (HB-982 addendum 34). */
// HB-1004 addenda 247-250 (batch 3.0.24): shape and error probes
// must survive a revoked Proxy — `Array.isArray` and `instanceof`
// run the proxy's getPrototypeOf trap, which throws a raw
// TypeError once the proxy is revoked, replacing the structured
// verdict the probe exists to produce. A value that cannot answer
// its own shape is simply not that shape.
/**
 * HB-1035 addendum 62: whether a chunk is exactly one
 * WebSocket control frame (FIN set, opcode 8 close / 9 ping
 * / 10 pong, short-form payload length, whole chunk —
 * masked or unmasked). Server-to-client frames are never
 * masked, but a host transport may surface either form.
 */
const isWsControlFrameChunk = (data) => {
    if (data.length < 2) {
        return false;
    }
    const first = data[0];
    const opcode = first & 0x0f;
    if ((first & 0x80) === 0 || (opcode !== 8 && opcode !== 9 && opcode !== 10)) {
        return false;
    }
    const second = data[1];
    const payloadLength = second & 0x7f;
    if (payloadLength >= 126) {
        return false;
    }
    const headerLength = (second & 0x80) !== 0 ? 6 : 2;
    return data.length === headerLength + payloadLength;
};
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return false;
    }
};
/**
 * A host ack is lawful only as void or a non-array object
 * (HB-676 addendum 199, fix1944, and the primitive-ack
 * addenda in this file): a primitive or array answer is
 * the port's definitive refusal, exactly like the
 * false/null answers the earlier addenda judged. The same
 * shape judges load answers, where undefined is the only
 * absent verdict and an object is the stored record.
 */
const isVoidOrObjectAck = (ack) => {
    if (ack === undefined) {
        return true;
    }
    if (typeof ack !== 'object' || ack === null || isArrayValue(ack)) {
        return false;
    }
    // fix2101 (HB-676 addendum 243): a record carrying the
    // definitive not-connected/not-delivered fields —
    // acknowledged false, or a non-empty error — is the
    // same refusal false/null already were, at every site
    // this shared predicate judges. Only those fields
    // judge; a throwing accessor is a refusal.
    try {
        const record = ack;
        if (record.acknowledged === false) {
            return false;
        }
        const error = record.error;
        return error === undefined || error === null || error === '' || error === false;
    }
    catch {
        return false;
    }
};
/**
 * The synchronous form of the refusal above, for send
 * sites that must throw on the spot: a primitive or array
 * return is refused at once, while an object or function
 * return may still be a thenable whose settled ack is
 * judged by isVoidOrObjectAck when it lands.
 */
const isRefusedSyncAck = (ack) => ack === null ||
    isArrayValue(ack) ||
    (ack !== undefined && typeof ack !== 'object' && typeof ack !== 'function') ||
    // fix2101 (HB-676 addendum 243): a synchronous record
    // with the definitive fields refuses on the spot like
    // false/null, instead of riding the thenable adoption.
    (typeof ack === 'object' && ack !== null && !isVoidOrObjectAck(ack));
// fix2322 (HB-676 addendum 266): the same definitive fields
// riding on otherwise lawful material — the transportFactory
// and fetchLatestVersion functions, the credsStore
// load/save/clear methods, the tcTokenStore get/set methods
// — state that material failed, so it must never become the
// client's foundation. This is the isVoidOrObjectAck field
// judgement above (acknowledged false, or a non-empty
// error/errors; this file's legacy error: 0 / [] reading
// stays definitive, unlike the session domain) applied to
// callables. A throwing field getter is a refusal, exactly
// as in the ack judgement above.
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
        if (error !== undefined && error !== null && error !== '' && error !== false) {
            return true;
        }
        const errors = record.errors;
        return errors !== undefined && errors !== null && errors !== '' && errors !== false;
    }
    catch {
        return true;
    }
};
// fix2582-fix2586 / fix2598 (HB-1015 addenda 169-170,
// HB-676 addenda 289-290, HB-891 addendum 10, HB-895
// addendum 13): the definitive judgement for an answer's
// Promise/thenable container, assessed before adoption
// discards it — a lawful creds record, pairing-window
// snapshot, connect/sendTracked/close ack or pre-key bundle
// inside a Promise carrying a definitive field was trusted,
// because only the settled answer was judged. The empty
// spellings (error/errors undefined, null, false, 0, '' or
// [], acknowledged true) state nothing and stay lawful —
// the canonical empty domain, unlike the legacy
// hasDefinitiveFields foundation judgement above, which
// keeps its error: 0 / errors: [] reading for the material
// it already judges. A throwing field getter is a refusal,
// exactly as in the ack judgement above. The judged
// container is settled before the slot verdict throws, so
// its rejection cannot orphan.
const hasDefinitiveAnswerFields = (value) => {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
        return false;
    }
    try {
        const record = value;
        if (record.acknowledged === false) {
            return true;
        }
        const errors = record.errors;
        if (isArrayValue(errors) ? errors.length > 0 : errors !== undefined && errors !== null && errors !== false && errors !== 0 && errors !== '') {
            return true;
        }
        const error = record.error;
        return error !== undefined && error !== null && error !== false && error !== 0 && error !== '' && !(isArrayValue(error) && error.length === 0);
    }
    catch {
        return true;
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
const isKernelError = (value) => {
    try {
        return value instanceof errors_js_1.KernelError;
    }
    catch {
        return false;
    }
};
const isConfigError = (value) => {
    try {
        return value instanceof errors_js_1.ConfigError;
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
/** Byte equality for two ADV secrets (HB-1050 addendum 6): the QR late-verdict hooks judge whether the secret a late save persisted is still the live one. */
const advSecretKeyEquals = (a, b) => {
    if (a === undefined || b === undefined) {
        return a === b;
    }
    if (a.length !== b.length) {
        return false;
    }
    let diff = 0;
    for (let i = 0; i < a.length; i += 1) {
        diff |= a[i] ^ b[i];
    }
    return diff === 0;
};
const isErrorValue = (value) => {
    try {
        return value instanceof Error;
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 250 / HB-1050 family: `typeof` alone answers
// 'function' for a revoked callable Proxy, yet every call on it
// throws — the verdict accepted a dead handler as live. A
// function that cannot answer its own prototype is not callable
// in any usable sense (the bus liveness pattern, addendum 215).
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
// HB-1004 addenda 134/141: read one host-supplied option, converting
// a throwing getter into the structured config refusal.
const hostRead = (read, code = 'bad-client-options') => {
    try {
        return read();
    }
    catch (error) {
        if (isConfigError(error)) {
            throw error;
        }
        throw new errors_js_1.ConfigError(code, 'client options could not be read (an accessor threw)');
    }
};
const MAX_CLIENT_URL_LENGTH = 8192;
// HB-1004 addendum 82: stringifying a foreign error can itself
// throw (a throwing message getter, a hostile toString) — inside
// the send-failure conversion that raw throw replaced the
// structured SessionError the caller was owed. Render defensively
// and cap the text.
const safeErrorMessage = (error) => {
    try {
        const text = isErrorValue(error) ? error.message : String(error);
        // HB-1018 addendum 115: cap like the kernel renderer —
        // a raw slice landing between the halves of a surrogate
        // pair echoed a manufactured U+FFFD artifact, and a lone
        // surrogate the source already carried rode verbatim.
        return typeof text === 'string' ? (0, safe_render_js_1.sliceWellFormed)((0, safe_render_js_1.toWellFormedText)(text), 512) : 'unknown error';
    }
    catch {
        return 'unknown error';
    }
};
/**
 * Route credentials that came out of a store through the single
 * normalization point (invariant B), exactly like initialCreds and
 * fresh material. A store is host code: its output may be a hand-built
 * or corrupted object despite the Credentials type, so the pair shape
 * is guarded before anything is dereferenced — a corrupt load fails
 * with a structured SessionError naming the field, never a raw
 * TypeError deep inside the handshake, and never a silent pass.
 */
// HB-1004 addendum 174: read one field off store output, converting
// a throwing getter into the structured bad-credentials refusal —
// the boundary promises that verdict for corrupt material, and a
// raw accessor throw used to escape connect() with no code at all.
const credsRead = (read) => {
    try {
        return read();
    }
    catch (error) {
        if (isSessionErrorValue(error)) {
            throw error;
        }
        throw new errors_js_1.SessionError('bad-credentials', 'credentials loaded from the store could not be read (an accessor threw)');
    }
};
const normalizeLoadedCreds = (stored) => {
    const identityKey = stored && typeof stored === 'object' ? credsRead(() => stored.identityKey) : undefined;
    const noiseKey = stored && typeof stored === 'object' ? credsRead(() => stored.noiseKey) : undefined;
    if (!stored ||
        typeof stored !== 'object' ||
        !identityKey ||
        typeof identityKey !== 'object' ||
        !noiseKey ||
        typeof noiseKey !== 'object') {
        throw new errors_js_1.SessionError('bad-credentials', 'credentials loaded from the store are missing the identityKey or noiseKey pair');
    }
    // HB-729 addendum 28: the rebuild below forwards known
    // fields only, so a stored foreign key never reached
    // normalizeCredentials' closed key set — a typo'd `mee`
    // loaded as an unregistered identity. The rebuild takes
    // the same verdict: foreign top-level and pair keys
    // refuse here.
    const LOADED_CREDENTIAL_KEYS = new Set([
        'identityKey',
        'noiseKey',
        'registrationId',
        'me',
        'advSecretKey',
        'accountDetails',
        'pairingCode',
        'pairingEphemeralKeyPair',
        'pairingCodeRef',
        'pairingCodeGeneratedAt',
        'lastAccountSyncTimestamp',
        'lastPropHash',
        'appStateSyncKeys',
        'appStateCollections',
        'companionEncStatic'
    ]);
    for (const storedKey of credsRead(() => Object.keys(stored))) {
        if (!LOADED_CREDENTIAL_KEYS.has(storedKey)) {
            throw new errors_js_1.SessionError('bad-credentials', 'credentials loaded from the store carry an unknown key');
        }
    }
    for (const pair of [identityKey, noiseKey]) {
        for (const pairKey of credsRead(() => Object.keys(pair))) {
            if (pairKey !== 'publicKey' && pairKey !== 'privateKey') {
                throw new errors_js_1.SessionError('bad-credentials', 'credentials loaded from the store carry an unknown key-pair key');
            }
        }
    }
    const identityPublic = credsRead(() => identityKey.publicKey);
    const identityPrivate = credsRead(() => identityKey.privateKey);
    const noisePublic = credsRead(() => noiseKey.publicKey);
    const noisePrivate = credsRead(() => noiseKey.privateKey);
    const registrationId = credsRead(() => stored.registrationId);
    const me = credsRead(() => stored.me);
    const advSecretKey = credsRead(() => stored.advSecretKey);
    const accountDetails = credsRead(() => stored.accountDetails);
    // HB-1035 addendum 6: the session-sync marks ride the same
    // normalization boundary as every other creds field — dropping
    // them here would make every restart answer its first dirty
    // mark as a first-ever mark.
    const lastAccountSyncTimestamp = credsRead(() => stored.lastAccountSyncTimestamp);
    const lastPropHash = credsRead(() => stored.lastPropHash);
    // HB-1035 addendum 14: the app-state records ride the same
    // boundary — dropping them here would lose every shared key
    // and collection version on restart.
    const appStateSyncKeys = credsRead(() => stored.appStateSyncKeys);
    const appStateCollections = credsRead(() => stored.appStateCollections);
    const companionEncStatic = credsRead(() => stored.companionEncStatic);
    const provisionalPairing = credsRead(() => (0, pairing_code_js_1.hasProvisionalPairingMarkers)(stored));
    // HB-975 addendum 70: only an absent me is absent — a
    // present null/falsy me used to load as unregistered
    // and silently re-pair over a registered identity. The
    // provisional placeholder drop applies to a well-formed
    // placeholder record; anything else present forwards
    // to the creds verdict.
    const dropProvisionalMe = provisionalPairing && typeof me === 'object' && me !== null;
    return (0, creds_js_1.normalizeCredentials)({
        identityKey: { public: identityPublic, private: identityPrivate },
        noiseKey: { public: noisePublic, private: noisePrivate },
        registrationId,
        ...(me !== undefined && !dropProvisionalMe ? { me } : {}),
        ...(advSecretKey !== undefined ? { advSecretKey } : {}),
        ...(accountDetails !== undefined ? { accountDetails } : {}),
        ...(lastAccountSyncTimestamp !== undefined ? { lastAccountSyncTimestamp } : {}),
        ...(lastPropHash !== undefined ? { lastPropHash } : {}),
        ...(appStateSyncKeys !== undefined ? { appStateSyncKeys } : {}),
        ...(appStateCollections !== undefined ? { appStateCollections } : {}),
        ...(companionEncStatic !== undefined ? { companionEncStatic } : {})
    });
};
const publicCredsView = (creds) => {
    return {
        registrationId: creds.registrationId,
        ...(creds.me ? { me: { ...creds.me } } : {}),
        identityKeyPublic: Buffer.from(creds.identityKey.publicKey),
        noiseKeyPublic: Buffer.from(creds.noiseKey.publicKey),
        advSecretPresent: creds.advSecretKey !== undefined,
        accountDetailsPresent: creds.accountDetails !== undefined,
        appStateSyncKeyCount: creds.appStateSyncKeys?.length ?? 0
    };
};
const PENDING_QUERY_LIMIT = 1000;
/** fix2051 (HB-982 addendum 229): length cap on a caller-supplied query id — it rides whole as a pending-table key (1,000 entries) and into error echoes. */
const MAX_SUPPLIED_QUERY_ID_LENGTH = 1024;
const DEFAULT_QUERY_TIMEOUT_MS = 10_000;
const MAX_QUERY_TIMEOUT_MS = 120_000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 30_000;
const DEFAULT_CREDS_LOAD_TIMEOUT_MS = 10_000;
/** Default bound on one tracked send's confirmed write (HB-891 addendum 1); see the ClientOptions field. */
const DEFAULT_SEND_TIMEOUT_MS = 30_000;
const EARLY_FRAME_LIMIT = 64;
/**
 * HB-899 add. 2 (3.0.29 regression): post-open receive-gap
 * window. Ghost data refused by the detached-transport guard
 * still consumed a peer send counter, so the next genuine
 * frame authenticates ahead of the receive counter; frames
 * inside this window are buffered in counter order until the
 * missing counters arrive, instead of failure-closing the
 * live session (and rejecting its pending queries) over a
 * local drop. The window is also the bound: a gap that never
 * fills grows past it frame by frame and takes the ordinary
 * HB-813 failure close.
 */
const RECV_GAP_MAX_COUNTERS = 8;
const RECV_GAP_MAX_FRAMES = 8;
/** HB-1035 addendum 14: cap on ib stanzas queued before the session opens (see preOpenIbQueue). */
const PRE_OPEN_IB_LIMIT = 16;
/** Total byte cap for queued pre-open ib stanzas (HB-734 addendum 1): a count cap alone lets 16 maximum-size stanzas park ~160 MiB until registration. Mirrors the early-frame byte budget. */
const PRE_OPEN_IB_MAX_BYTES = 16 * 1024 * 1024;
/** Node budget for one pre-open ib byte estimate; past it the stanza is treated as over-budget and not queued. */
const PRE_OPEN_IB_ESTIMATE_NODE_BUDGET = 100_000;
/**
 * HB-734 addendum 1: retained-size estimate for one decoded
 * stanza — tag, attribute keys/values, string content and
 * byte content across the whole tree. The walk is iterative
 * and budgeted: a tree past the node budget (or a cycle a
 * hostile shape could smuggle) answers over-budget instead
 * of walking without bound.
 */
const estimateBinaryNodeBytes = (root) => {
    let total = 0;
    let examined = 0;
    const seen = new Set();
    const stack = [root];
    while (stack.length > 0) {
        const node = stack.pop();
        examined += 1;
        if (examined > PRE_OPEN_IB_ESTIMATE_NODE_BUDGET || seen.has(node)) {
            return Number.MAX_SAFE_INTEGER;
        }
        seen.add(node);
        total += node.tag.length;
        for (const [key, value] of Object.entries(node.attrs)) {
            total += key.length + value.length;
        }
        const content = node.content;
        if (typeof content === 'string') {
            total += content.length;
        }
        else if (content instanceof Uint8Array) {
            total += content.byteLength;
        }
        else if (content !== undefined) {
            for (const child of content) {
                stack.push(child);
            }
        }
        if (total > PRE_OPEN_IB_MAX_BYTES) {
            return total;
        }
    }
    return total;
};
/** Total byte cap for parked pre-handshake frames (HB-734): a count cap alone lets 64 maximum-size frames park ~640 MiB. Mirrors the 16 MiB wire bound. */
const EARLY_FRAME_MAX_BYTES = 16 * 1024 * 1024;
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
/** HB-1026 addendum 5: cap on pair-device iq results owed from the early-frame window — the ref queue's own bound, since each owed result rides one pair-device stanza (invariant A). */
const PENDING_PAIR_DEVICE_IQ_LIMIT = QR_REF_LIMIT;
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
/** HB-1035 addendum 11: one dirty-groups participating fetch per window; marks repeating inside it coalesce. */
const DIRTY_GROUPS_COALESCE_MS = 30_000;
/** HB-1035 addendum 14 (3.0.22): one account_sync clean per mark per window; identical marks repeating inside it coalesce instead of serializing one clean each. */
const DIRTY_ACCOUNT_SYNC_COALESCE_MS = 30_000;
/** HB-982 addendum 105: cap on a host-supplied pairing challenge value — a QR payload is a short token string, never a flood vector for QR consumers. */
const MAX_CHALLENGE_VALUE_CHARS = 4096;
/** HB-982 addendum 105: epoch-millisecond ceiling (year 2100) for a challenge expiry, the same domain the creds boundary enforces. */
const MAX_CHALLENGE_EXPIRES_AT_MS = 4_102_444_800_000;
/**
 * HB-1053: server close codes that revoke the session itself
 * (unauthorized, forbidden, session replaced, logged out) —
 * reconnecting cannot change the verdict, so the client goes
 * straight to `failed` instead of burning its attempt budget
 * on reconnect cycles the server will refuse identically.
 */
const TERMINAL_SERVER_CLOSE_CODES = new Set([401, 403, 411, 440]);
/** HB-1053 addendum 2: 515 restarts exempt from the attempt budget in a row; past this the restart charges. */
const MAX_RESTART_515_BURST = 3;
const CLIENT_OPTION_KEYS = new Set([
    'url',
    'credsStore',
    'tcTokenStore',
    'initialCreds',
    'signalProvider',
    'transportFactory',
    'headers',
    'routingInfo',
    'announcePresence',
    'payloadOptions',
    'fetchLatestVersion',
    'pairingMode',
    'pairingCodeTimeoutMs',
    'qrTimeoutMs',
    'connectTimeoutMs',
    'credsLoadTimeoutMs',
    'sendTimeoutMs',
    'keepAliveIntervalMs',
    'fireInitQueries',
    'partialFrameTimeoutMs',
    'signedPreKeyRotationMs',
    'prewarmDelayMs',
    'flushTimeoutMs',
    'reconnect',
    'certRootPublicKey',
    'certRootSerial',
    'certNowSeconds'
]);
const CLIENT_RECONNECT_KEYS = new Set(['enabled', 'backoff']);
const CLIENT_BACKOFF_KEYS = new Set(['baseMs', 'factor', 'maxMs']);
const rejectUnknownClientKeys = (record, known, what) => {
    let keys;
    try {
        keys = Object.keys(record);
    }
    catch {
        throw new errors_js_1.ConfigError('bad-client-options', `${what} could not be read (an accessor threw)`);
    }
    if (keys.length > 64) {
        throw new errors_js_1.ConfigError('bad-client-options', `${what} carry too many keys`);
    }
    for (const key of keys) {
        if (!known.has(key)) {
            throw new errors_js_1.ConfigError('bad-client-options', `${what} received an unrecognised key: ${(0, safe_render_js_1.sliceWellFormed)(key, 512)}`, { key: (0, safe_render_js_1.sliceWellFormed)(key, 512) });
        }
    }
};
/** HB-1053 addendum 2: an open session at least this old counts as stable — its 515 starts a fresh burst. */
const RESTART_515_STABLE_MS = 30_000;
/**
 * HB-1035 addendum 2: bound on waiting for async stanza handlers to
 * settle before the core ack goes out anyway — the ack means the
 * stanza was processed, but a handler that never settles must not
 * strand the ack (and the server's redelivery state) forever.
 * Addendum 37: this is only the floor for handlers that declare no
 * bound of their own — a handler whose legitimate bounded pipeline
 * outlasts 5 s (the messages receive pipeline's 30 s lock bound)
 * was acked before its settlement, so a transient decline landing
 * after the bound could no longer withhold the ack and the stanza
 * was lost for good. A registration may declare its pipeline's
 * settle bound (onNode options); the ack bound for a stanza is
 * the largest bound its settling handlers declared, never below
 * this floor.
 */
const ACK_SETTLE_BOUND_MS = 5_000;
/**
 * HB-1035 addendum 12: ceiling on simultaneously armed ack
 * settle-bound timers. Addendum 13: past the ceiling a stanza
 * keeps its deadline through the single shared overflow timer
 * (see ackOverflowEntries) — the cap bounds timer count, it
 * never drops a stanza's ack bound.
 */
const MAX_ACK_BOUND_TIMERS = 1_000;
/**
 * HB-1035 addendum 18: ceiling on the overflow deadline queue
 * itself. The queue used to grow without bound past the timer
 * cap — every entry retains its stanza closure until its
 * deadline, so retention scaled with flood rate × bound.
 * Past this ceiling a stanza is acked immediately (its bound
 * shortens to zero; the ack is never dropped), keeping total
 * outstanding ack waits at timers + overflow.
 */
const MAX_ACK_OVERFLOW_ENTRIES = 1_000;
/**
 * HB-1035 addendum 42: ceiling on remembered app-state key
 * requests. The set dedupes key-share fetches once per id per
 * session (addendum 26), but it had no cap and survived
 * transport closes, so server-named missing ids accumulated
 * for the client's whole life. Past the ceiling the oldest
 * mark evicts first (FIFO: the ids most likely already
 * resolved or stale), and a transport close clears the set
 * with the session it belonged to.
 */
const MAX_APP_STATE_KEY_REQUESTED = 256;
/**
 * HB-891 addendum 8: ceiling on tracked sends registered at
 * once (queued behind the dispatch chain plus the one
 * dispatching). The chain above (SendQueue) and the transport
 * buffer below are both capped; the client's own chain was
 * not, so a slow-but-settling write accumulated one chain
 * link per send without refusal. Past the ceiling a tracked
 * send refuses queue-full before registering.
 */
const MAX_TRACKED_SEND_QUEUE = 1_000;
/**
 * HB-795 addendum 64: ceilings on the onNode registry — the
 * distinct stanza tags and the registrations per tag. The
 * registry is host-driven and dispose returns it to zero,
 * but invariant A bounds every collection during its life,
 * not only at teardown. Repeat subscriptions of a registered
 * handler (refcounted, addendum 49) do not count against the
 * caps; only new tags/registrations refuse.
 */
const MAX_NODE_HANDLER_TAGS = 256;
const MAX_NODE_HANDLERS_PER_TAG = 256;
/** fix2050 (HB-795 addendum 145): length cap on one stanza tag — the count caps alone let 256 megabyte-long tags ride as Map keys for the client's life. */
const MAX_NODE_HANDLER_TAG_LENGTH = 256;
/** HB-676 addendum 152: ceiling on app-state/participating subscriber registrations. */
const MAX_SESSION_SUBSCRIBERS = 256;
/**
 * HB-561 addendum 2: ceiling on remembered receipt-handoff
 * failures awaiting their stanza's ack decision. A failure
 * is consumed by that decision (or cleared with the
 * session), so the set only ever holds ids whose ack is
 * still outstanding; past the ceiling the oldest evicts.
 */
const MAX_RECEIPT_HANDOFF_FAILURES = 1_000;
/** Longest announced presence name (the creds me.name bound, HB-914 addendum 11). */
const MAX_PRESENCE_NAME_LENGTH = 1024;
const PRESENCE_NAME_FORBIDDEN = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
/**
 * HB-914 addendum 17: the announced-name verdict the presence
 * service applies (addendum 11), shared by the client's own
 * announce paths: the '@'-stripped form rides the stanza only
 * when something remains inside the length cap and outside
 * the forbidden class; anything else announces unnamed.
 */
const announcedPresenceNameOf = (name) => {
    if (typeof name !== 'string') {
        return undefined;
    }
    const stripped = name.replace(/@/g, '');
    if (stripped.trim().length === 0 || stripped.length > MAX_PRESENCE_NAME_LENGTH || PRESENCE_NAME_FORBIDDEN.test(stripped)) {
        return undefined;
    }
    return stripped;
};
/**
 * HB-895 addendum 9: bound on waiting for a host transport's
 * close() to settle on the failure-close path before the close
 * is driven synthetically — a close() that never settles and
 * never emits the close event used to leave the session a
 * zombie `registered` forever, with no recovery and no signal
 * to the host.
 */
const TRANSPORT_CLOSE_BOUND_MS = 5_000;
/**
 * HB-1035 addendum 8: a stanza handler's promise may resolve to
 * this value to decline the core ack for that stanza — the stanza
 * was not committed (queue overflow, disposed service), so the
 * server must redeliver it instead of treating it as received.
 * Any other resolution (including undefined) keeps the ack.
 */
exports.ACK_DECLINED = Symbol('aunucore.ack-declined');
/**
 * Cap on one ack-echoed identifier (HB-982 addendum 76),
 * aligned with the receive guard's identifier cap: the core
 * ack echoed a 5.000-character stanza id and group address
 * onto the wire verbatim while every messages-path surface
 * already refused overlong identifiers.
 */
const MAX_ACK_ATTR_LENGTH = 1024;
/**
 * Non-blank wire attribute: a string with at least one
 * non-whitespace character and no whitespace/control byte anywhere
 * (HB-1018 addendum 30: the trim-only check echoed 'a b' and
 * C0/DEL-bearing identifiers into the core ack verbatim).
 * HB-982 addendum 76: overlong values count as absent too, so
 * an unbindable-length id or address draws no ack (or no echo)
 * instead of an unbounded one.
 */
const isNonBlankAttr = (value) => typeof value === 'string' && value.length > 0 && value.length <= MAX_ACK_ATTR_LENGTH && !/[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value);
/**
 * Ack address bindings (HB-1035 addendum 3): an ack is addressed
 * to the stanza's chat, so `to` must be a known chat domain with
 * a digit user part — or the bare server address a server
 * notification carries. Participant/recipient name users.
 */
// fix1315: the ack bindings take the receive bindings'
// segment discipline — a non-zero capped digit segment
// (user 0 is no account, an overlong segment names no
// chat) and the per-class device rule (group/newsletter
// carry no device suffix; a user device must be keyable).
// The plain digit test acked ghost chats the receive
// binding never bound, retiring their stanzas.
const isAckDigitSegment = (segment) => /^\d+$/.test(segment) && /^(?:0|[1-9][0-9]{0,31})$/.test(segment.replace(/^0+(?=\d)/, '')) && segment.replace(/^0+(?=\d)/, '') !== '0';
const ackDeviceIndexOf = (jid) => {
    const at = jid.lastIndexOf('@');
    const userPart = at > 0 ? jid.slice(0, at) : jid;
    const colon = userPart.lastIndexOf(':');
    if (colon <= 0) {
        return 0;
    }
    const deviceText = userPart.slice(colon + 1);
    if (!/^\d+$/.test(deviceText)) {
        return undefined;
    }
    const device = Number(deviceText);
    return Number.isSafeInteger(device) && device <= 255 ? device : undefined;
};
const isAckChatAddress = (value) => {
    // HB-1035 addendum 14: the server address binds in both
    // decoded spellings — the JID-pair form ('@s.whatsapp.net')
    // and the dictionary-token form ('s.whatsapp.net') a
    // token-encoded stanza decodes to.
    if ((0, iq_js_1.isServerJid)(value) || (0, index_js_1.parseServerAddress)(value) !== undefined) {
        return true;
    }
    // The recorded interop form is a chat domain of its own.
    const interop = (0, interop_js_1.parseInteropJid)(value);
    if (interop !== undefined && isAckDigitSegment(interop.user)) {
        return true;
    }
    const parsed = (0, index_js_1.parseJid)(value);
    if (parsed === undefined) {
        return false;
    }
    switch ((0, identity_js_1.classifyAddress)(value)) {
        case 'user-pn':
        case 'user-lid':
            return isAckDigitSegment(parsed.user) && ackDeviceIndexOf(value) !== undefined;
        case 'newsletter':
            return isAckDigitSegment(parsed.user) && ackDeviceIndexOf(value) === 0;
        case 'group': {
            const segments = parsed.user.split('-');
            return segments.length <= 2 && segments.every(isAckDigitSegment) && ackDeviceIndexOf(value) === 0;
        }
        case 'broadcast':
            return parsed.user === 'status' || isAckDigitSegment(parsed.user);
        default:
            return false;
    }
};
const isAckUserAddress = (value) => {
    const kind = (0, identity_js_1.classifyAddress)(value);
    if (kind !== 'user-pn' && kind !== 'user-lid') {
        return false;
    }
    const parsed = (0, index_js_1.parseJid)(value);
    return parsed !== undefined && isAckDigitSegment(parsed.user) && ackDeviceIndexOf(value) !== undefined;
};
/** Stanza types an ack may echo, per class (HB-1035 addendum 3): the recorded type sets, never a verbatim ghost type. */
const ACK_MESSAGE_TYPES = new Set(['text', 'media', 'reaction', 'poll', 'event']);
const ACK_RECEIPT_TYPES = new Set(['read', 'read-self', 'played', 'played-self', 'sender', 'retry', 'mediaretry']);
const ACK_NOTIFICATION_TYPE = /^w:[a-z0-9]{1,16}$/;
const ackTypeEcho = (stanzaClass, type) => {
    if (!isNonBlankAttr(type)) {
        return undefined;
    }
    switch (stanzaClass) {
        case 'message':
            return ACK_MESSAGE_TYPES.has(type) ? type : undefined;
        case 'receipt':
            return ACK_RECEIPT_TYPES.has(type) ? type : undefined;
        case 'notification':
            return ACK_NOTIFICATION_TYPE.test(type) ? type : undefined;
        default:
            return undefined;
    }
};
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
    return bare.trim().length === 0 || (0, iq_js_1.isServerJid)(from);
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
    // HB-542 addendum 2: a sub-50ms interval turns the keep-alive
    // into an iq ping storm (one ping per interval, each pending
    // up to the query timeout) — floor it like the transport does.
    return sanitized === undefined ? DEFAULT_KEEP_ALIVE_MS : Math.max(50, Math.min(sanitized, MAX_KEEP_ALIVE_MS));
};
/**
 * HB-542 addendum 4: the QR challenge lifetime takes a floor —
 * a 1 ms lifetime emitted the whole reissue budget (7
 * challenges) inside 8 ms and closed the attempt before a human
 * could scan the first code. A positive value under the floor
 * rises to it, the keep-alive pattern.
 * HB-542 addendum 5: it takes a ceiling too — the server's ref
 * expires in tens of seconds (60 s first, 20 s after), so an
 * absurd lifetime advertised a dead QR as live for its whole
 * span and the rotation never turned: pairing wedged in
 * awaiting-scan until the server dropped the session. The cap
 * is the first-ref lifetime itself, the longest a server ref
 * is ever good for.
 */
const MIN_QR_TIMEOUT_MS = 1000;
const MAX_QR_TIMEOUT_MS = DEFAULT_QR_FIRST_TIMEOUT_MS;
const sanitizeQrTimeoutMs = (value) => {
    const sanitized = sanitizePositiveMs(value);
    return sanitized === undefined ? undefined : Math.min(Math.max(MIN_QR_TIMEOUT_MS, sanitized), MAX_QR_TIMEOUT_MS);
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
    // HB-542 addendum 3: a positive cadence under a minute is a
    // rotation storm (a mint+upload per tick), never a legitimate
    // rotation schedule — floor it at 60 s like the keep-alive
    // floor, with 0 still disabling.
    return Math.min(Math.max(60_000, Math.round(value)), MAX_TIMER_MS);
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
 * HB-542 addendum 6: the anti-wedge bounds (connect, creds
 * load, tracked send) take a ceiling. Their whole purpose is
 * to fail an attempt whose counterpart never settles; an
 * absurd configured value (a day, up to the 24-day timer
 * range) silently removed the bound it was meant to set.
 * Five minutes sits far past every default (10–30 s) and the
 * 120 s query cap, so no legitimate slow counterpart is cut
 * off — the bound only refuses to stop being one.
 */
const MAX_BOUND_TIMEOUT_MS = 300_000;
const sanitizeBoundTimeoutMs = (value) => {
    const sanitized = sanitizePositiveMs(value);
    return sanitized === undefined ? undefined : Math.min(sanitized, MAX_BOUND_TIMEOUT_MS);
};
/** fix1358 (HB-1059 addendum 10): ceiling on unsettled underlying credential-store writes per store; saves past it coalesce into one batch flushed with the newest snapshot, instead of each retaining its own chain node behind a wedged store. */
const MAX_PENDING_STORE_SAVES = 16;
const STORE_SAVE_STATE_KEY = Symbol.for('aunucore.creds-save-state.v1');
const STORE_WINDOW_STATE_KEY = Symbol.for('aunucore.pairing-window-state.v1');
// HB-948 addendum 7: the fallback for a store that refuses the
// property (frozen/sealed host object) must be shared across the
// dual ESM+CJS module copies exactly like the symbol-keyed
// property is — a per-copy WeakMap gave each copy its own save
// chain over one frozen store, so a stale save landed over its
// successor with no repair. The fallback maps live on globalThis
// under global-registry symbols, keyed by store identity.
const globalFallbackMap = (name) => {
    const key = Symbol.for(name);
    const holder = globalThis;
    const existing = holder[key];
    if (existing instanceof WeakMap) {
        return existing;
    }
    const created = new WeakMap();
    holder[key] = created;
    return created;
};
const storeSaveStateFallback = globalFallbackMap('aunucore.creds-save-state-fallback.v1');
const storeWindowStateFallback = globalFallbackMap('aunucore.pairing-window-state-fallback.v1');
const attachStoreState = (store, key, fallback, create, isValid) => {
    try {
        const existing = store[key];
        if (isValid(existing)) {
            return existing;
        }
        const state = create();
        Object.defineProperty(store, key, { value: state, writable: true, configurable: true });
        return state;
    }
    catch {
        const existing = fallback.get(store);
        if (existing !== undefined) {
            return existing;
        }
        const state = create();
        fallback.set(store, state);
        return state;
    }
};
const storeSaveStateOf = (store) => attachStoreState(store, STORE_SAVE_STATE_KEY, storeSaveStateFallback, () => ({ chain: Promise.resolve(), latestSeq: 0, landedSeq: 0, latestSnapshot: undefined, pendingSaves: 0, batch: undefined }), (value) => typeof value === 'object' &&
    value !== null &&
    typeof value.latestSeq === 'number' &&
    typeof value.landedSeq === 'number' &&
    typeof value.chain === 'object');
const storeWindowStateOf = (store) => attachStoreState(store, STORE_WINDOW_STATE_KEY, storeWindowStateFallback, () => ({ latestSeq: 0, landedSeq: 0, latest: undefined }), (value) => typeof value === 'object' &&
    value !== null &&
    typeof value.latestSeq === 'number' &&
    typeof value.landedSeq === 'number');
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
    // HB-1004 addendum 121: the shape reads run under a guard — a
    // transport lookalike whose `connect` getter throws used to
    // escape raw past buildTransport's structured verdict. An
    // unreadable shape is simply not a transport.
    // HB-1004 addendum 345: `typeof` alone answers 'function'
    // for a revoked callable Proxy, yet every call on it
    // throws — the verdict accepted a dead transport as live
    // and the attempt failed later as connect-failed instead
    // of invalid-transport. Each member takes the liveness
    // probe beside the typeof verdict, exactly as the
    // handler verdicts in this tree do.
    try {
        // fix2505 (HB-676 addendum 276): a method carrying a
        // definitive failure field is a method stated failed —
        // registering handlers over it ran a session on a
        // transport its own surface had refused. Each slot is
        // read once and takes the liveness + definitive
        // judgement together.
        const connect = candidate.connect;
        const send = candidate.send;
        const close = candidate.close;
        const dispose = candidate.dispose;
        const onData = candidate.onData;
        const onClose = candidate.onClose;
        const onError = candidate.onError;
        return (isLiveFunction(connect) &&
            !hasDefinitiveFields(connect) &&
            isLiveFunction(send) &&
            !hasDefinitiveFields(send) &&
            isLiveFunction(close) &&
            !hasDefinitiveFields(close) &&
            isLiveFunction(dispose) &&
            !hasDefinitiveFields(dispose) &&
            isLiveFunction(onData) &&
            !hasDefinitiveFields(onData) &&
            isLiveFunction(onClose) &&
            !hasDefinitiveFields(onClose) &&
            isLiveFunction(onError) &&
            !hasDefinitiveFields(onError));
    }
    catch {
        return false;
    }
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
// HB-1004 addendum 72: exact key lengths are judged by the
// intrinsic view length — a shadowed own `length` claiming 32/64
// for a shorter view passed this gate the same way it passed the
// payload composer.
const bundleTypedArrayByteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array).prototype, 'byteLength')?.get;
// HB-1004 addendum 248: the intrinsic getter throws a raw
// TypeError on a Proxy-wrapped view (incompatible receiver). An
// unmeasurable view reports -1 — a length no exact-length gate
// accepts — so the bundle verdict refuses it structured.
const bundleByteLength = (bytes) => {
    try {
        return bundleTypedArrayByteLength ? bundleTypedArrayByteLength.call(bytes) : bytes.byteLength;
    }
    catch {
        return -1;
    }
};
/** HB-982 addendum 143: the routed stream intro's 24-bit routing-length ceiling (the noise layer's MAX_WIRE_LENGTH), enforced at construction. */
const MAX_ROUTING_INFO_LENGTH = 0xffffff;
// HB-1004 addendum 303: the intrinsic subarray builds its
// result through Symbol.species — a subclass whose species
// fabricates another buffer silently substituted foreign
// bytes for the measured view at every bundle/key copy site
// below. Copy per index into an owned allocation instead
// (the addendum 274/302 shape): no species, no subarray
// member, no shadowed length is ever consulted — only the
// intrinsic byte length and the view's own elements. Every
// caller gates the intrinsic length first, so an
// unmeasurable view copies as empty here and is refused by
// its own gate.
const bundleIntrinsicSubarray = (bytes, begin, end) => {
    const length = bundleByteLength(bytes);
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
/**
 * HB-945 addendum 1: a bundle public key is exactly 32 raw
 * bytes or 33 bytes carrying the 0x05 type prefix — a 33-byte
 * key with any other leading byte passed the length gate and
 * was uploaded whole (rawKey only strips 0x05).
 */
const isBundlePublicKey = (value) => {
    if (!isByteArray(value)) {
        return false;
    }
    const length = bundleByteLength(value);
    if (length === 32) {
        return true;
    }
    if (length !== 33) {
        return false;
    }
    try {
        return bundleIntrinsicSubarray(value, 0, 1)[0] === 0x05;
    }
    catch {
        return false;
    }
};
function snapshotOwnPreKeyBundle(bundle, requirePreKeys = false) {
    const fail = (what) => {
        throw new errors_js_1.SessionError('prekey-bundle-failed', `the signal provider resolved "ownPreKeyBundle" with a malformed bundle: ${what}`);
    };
    // HB-1004 addendum 112: every field is read exactly once into
    // the snapshot below, and callers use the snapshot — never the
    // provider's object. The shape assert used to read keyId,
    // keyPair and signature for its checks and the upload path
    // re-read them, so a changing getter validated as one bundle
    // and uploaded (or crashed) as another, degrading the
    // structured prekey-bundle-failed verdict to 'unknown'. A
    // getter that throws on its single read is the same verdict.
    const read = (get, what) => {
        try {
            return get();
        }
        catch {
            return fail(what);
        }
    };
    if (bundle === null || typeof bundle !== 'object') {
        fail('the bundle is not an object');
    }
    // fix2168 (HB-895 addendum 11): lawful key material beside
    // a definitive refusal record (acknowledged:false or a
    // non-empty error) is still a refused bundle — the provider
    // said the read failed, so its keys must not be published
    // or enter a registration payload. The same judgement
    // covers the signed pre-key and each one-time entry below.
    if (!isVoidOrObjectAck(bundle)) {
        fail('the bundle carries a definitive refusal record');
    }
    const candidate = bundle;
    const signed = read(() => candidate.signedPreKey, 'signedPreKey could not be read');
    if (signed === null || typeof signed !== 'object') {
        fail('signedPreKey is not an object');
    }
    // fix2168: see the bundle-head judgement above.
    if (!isVoidOrObjectAck(signed)) {
        fail('signedPreKey carries a definitive refusal record');
    }
    const spk = signed;
    const spkKeyId = read(() => spk.keyId, 'signedPreKey.keyId could not be read');
    if (typeof spkKeyId !== 'number' || !Number.isInteger(spkKeyId) || spkKeyId < 0 || spkKeyId > 2_147_483_647) {
        fail('signedPreKey.keyId is not a valid key id');
    }
    const spkKeyPair = read(() => spk.keyPair, 'signedPreKey.keyPair could not be read');
    if (spkKeyPair === null || typeof spkKeyPair !== 'object') {
        fail('signedPreKey.keyPair is not an object');
    }
    const spkPair = spkKeyPair;
    const publicKey = read(() => spkPair.publicKey, 'signedPreKey.keyPair.publicKey could not be read');
    if (!isBundlePublicKey(publicKey)) {
        fail('signedPreKey.keyPair.publicKey is not a 32-byte key or a 33-byte 0x05-prefixed key');
    }
    const spkPrivateKey = read(() => spkPair.privateKey, 'signedPreKey.keyPair.privateKey could not be read');
    if (!isByteArray(spkPrivateKey) || bundleByteLength(spkPrivateKey) <= 0) {
        fail('signedPreKey.keyPair.privateKey is not key material');
    }
    const signature = read(() => spk.signature, 'signedPreKey.signature could not be read');
    if (!isByteArray(signature) || bundleByteLength(signature) !== 64) {
        fail('signedPreKey.signature is not a 64-byte signature');
    }
    const preKeysRaw = read(() => candidate.preKeys, 'preKeys could not be read');
    if (!isArrayValue(preKeysRaw)) {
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
    // HB-1004 addendum 248: snapshot the entry list through the
    // guarded read — a Proxy-wrapped array whose length or
    // iterator throws takes the structured bundle verdict
    // instead of escaping raw past the shape gate.
    const preKeysList = read(() => [...preKeysRaw], 'preKeys could not be read');
    if (requirePreKeys && preKeysList.length === 0) {
        fail('preKeys is empty but one-time keys were requested');
    }
    if (preKeysList.length > PREKEY_BUNDLE_MAX_ENTRIES) {
        fail('preKeys carries more entries than a bundle may publish');
    }
    const preKeys = [];
    for (const entry of preKeysList) {
        if (entry === null || typeof entry !== 'object') {
            fail('a preKeys entry is not an object');
        }
        // fix2168: see the bundle-head judgement above.
        if (!isVoidOrObjectAck(entry)) {
            fail('a preKeys entry carries a definitive refusal record');
        }
        const preKey = entry;
        const entryKeyId = read(() => preKey.keyId, 'a preKeys entry keyId could not be read');
        if (typeof entryKeyId !== 'number' || !Number.isInteger(entryKeyId) || entryKeyId < 0 || entryKeyId > 2_147_483_647) {
            fail('a preKeys entry keyId is not a valid key id');
        }
        const entryKeyPair = read(() => preKey.keyPair, 'a preKeys entry keyPair could not be read');
        if (entryKeyPair === null || typeof entryKeyPair !== 'object') {
            fail('a preKeys entry keyPair is not an object');
        }
        const entryPair = entryKeyPair;
        const entryPublicKey = read(() => entryPair.publicKey, 'a preKeys entry publicKey could not be read');
        if (!isBundlePublicKey(entryPublicKey)) {
            fail('a preKeys entry publicKey is not a 32-byte key or a 33-byte 0x05-prefixed key');
        }
        const entryPrivateKey = read(() => entryPair.privateKey, 'a preKeys entry privateKey could not be read');
        if (!isByteArray(entryPrivateKey) || bundleByteLength(entryPrivateKey) <= 0) {
            fail('a preKeys entry privateKey is not key material');
        }
        preKeys.push({
            keyId: entryKeyId,
            keyPair: {
                publicKey: read(() => new Uint8Array(bundleIntrinsicSubarray(entryPublicKey, 0, bundleByteLength(entryPublicKey))), 'a preKeys entry publicKey could not be copied'),
                privateKey: read(() => new Uint8Array(bundleIntrinsicSubarray(entryPrivateKey, 0, bundleByteLength(entryPrivateKey))), 'a preKeys entry privateKey could not be copied')
            }
        });
    }
    const changed = read(() => candidate.signedPreKeyChanged, 'signedPreKeyChanged could not be read');
    return {
        signedPreKey: {
            keyId: spkKeyId,
            keyPair: {
                publicKey: read(() => new Uint8Array(bundleIntrinsicSubarray(publicKey, 0, bundleByteLength(publicKey))), 'signedPreKey.keyPair.publicKey could not be copied'),
                privateKey: read(() => new Uint8Array(bundleIntrinsicSubarray(spkPrivateKey, 0, bundleByteLength(spkPrivateKey))), 'signedPreKey.keyPair.privateKey could not be copied')
            },
            signature: read(() => new Uint8Array(bundleIntrinsicSubarray(signature, 0, bundleByteLength(signature))), 'signedPreKey.signature could not be copied')
        },
        preKeys,
        signedPreKeyChanged: changed === true
    };
}
/**
 * Deep-copy raw seed credentials out of caller reach without
 * validating them (see constructor). HB-1004 addendum 174: every
 * field read goes through hostRead — a throwing getter on the
 * caller's object is the structured bad-client-options refusal,
 * never a raw throw out of createClient. Values themselves stay
 * unvalidated here; normalization judges them on the load path.
 */
const snapshotRawCredentials = (raw) => {
    if (!raw || typeof raw !== 'object') {
        return raw;
    }
    // HB-729 addendum 44: this rebuild used to keep only the
    // keys it knew and drop the rest in silence, so a seed
    // carrying an unknown key (`mee`) reached the load path
    // already laundered — normalizeCredentials never saw the
    // key it exists to refuse, and the client re-paired over
    // a registered identity. Unknown keys now ride the
    // snapshot through to the load path, where the closed-key
    // verdict refuses them exactly as it refuses a direct
    // normalize. The forward is capped: one forwarded unknown
    // already carries the verdict, and a hostile record must
    // not turn the snapshot into an unbounded copy.
    const forwardUnknownKeys = (record, known, target) => {
        let forwarded = 0;
        for (const key of hostRead(() => Object.keys(record))) {
            if (known.has(key)) {
                continue;
            }
            // HB-729 addendum 53 (fix1701): define the
            // key, never assign it — assigning
            // "__proto__" installs the snapshot's
            // prototype instead of creating the own
            // key the closed-key verdict judges, so
            // inherited me/advSecretKey loaded as a
            // registered identity. A defined own key
            // rides to the verdict like every other
            // unknown key.
            Object.defineProperty(target, key, {
                value: hostRead(() => record[key]),
                enumerable: true,
                configurable: true,
                writable: true
            });
            forwarded += 1;
            if (forwarded >= 64) {
                return;
            }
        }
    };
    const PAIR_KEYS = new Set(['public', 'private']);
    const copyMaterial = (value) => hostRead(() => (isByteArray(value) && bundleByteLength(value) >= 0 ? Buffer.from(bundleIntrinsicSubarray(value, 0, bundleByteLength(value))) : value));
    const copyPair = (pair) => {
        if (!pair || typeof pair !== 'object') {
            return pair;
        }
        const record = pair;
        const publicMaterial = hostRead(() => record.public);
        const privateMaterial = hostRead(() => record.private);
        const copied = { public: copyMaterial(publicMaterial), private: copyMaterial(privateMaterial) };
        forwardUnknownKeys(pair, PAIR_KEYS, copied);
        return copied;
    };
    const identityKey = hostRead(() => raw.identityKey);
    const noiseKey = hostRead(() => raw.noiseKey);
    const registrationId = hostRead(() => raw.registrationId);
    const me = hostRead(() => raw.me);
    const advSecretKey = hostRead(() => raw.advSecretKey);
    const accountDetails = hostRead(() => raw.accountDetails);
    const pairingCode = hostRead(() => raw.pairingCode);
    const pairingEphemeralKeyPair = hostRead(() => raw.pairingEphemeralKeyPair);
    const pairingCodeRef = hostRead(() => raw.pairingCodeRef);
    const pairingCodeGeneratedAt = hostRead(() => raw.pairingCodeGeneratedAt);
    const lastAccountSyncTimestamp = hostRead(() => raw.lastAccountSyncTimestamp);
    const lastPropHash = hostRead(() => raw.lastPropHash);
    const appStateSyncKeys = hostRead(() => raw.appStateSyncKeys);
    const appStateCollections = hostRead(() => raw.appStateCollections);
    const companionEncStatic = hostRead(() => raw.companionEncStatic);
    // HB-1035 addendum 14: the app-state records are copied
    // record-by-record like `me` below — a host mutating its
    // record objects after construction must not rewrite the
    // credentials this client already accepted. Shapes stay
    // unvalidated here; normalization judges them on load.
    const APP_STATE_KEY_RECORD_KEYS = new Set(['keyId', 'keyData', 'fingerprint', 'timestamp']);
    const copyAppStateSyncKeys = (value) => {
        if (!isArrayValue(value)) {
            return value;
        }
        // HB-1004 addendum 319: the copy walked the array with
        // a raw `.map` — the `length`/`map`/index reads
        // themselves were unguarded, so an array whose index
        // getter or shadowed `map` threw escaped createClient
        // as a raw TypeError with no code. Walk indices
        // manually through hostRead like normalizeAppStateSyncKeys
        // does, and cap the walk: one record past the sync-key
        // cap already carries the load path's refusal, so a
        // lying length cannot stretch the copy.
        const count = hostRead(() => value.length);
        if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
            return value;
        }
        const copied = [];
        const examined = Math.min(count, creds_js_1.MAX_APP_STATE_SYNC_KEYS + 1);
        for (let index = 0; index < examined; index += 1) {
            const entry = hostRead(() => value[index]);
            if (!entry || typeof entry !== 'object') {
                copied.push(entry);
                continue;
            }
            const record = entry;
            const keyId = hostRead(() => record.keyId);
            const keyData = hostRead(() => record.keyData);
            const fingerprint = hostRead(() => record.fingerprint);
            const timestamp = hostRead(() => record.timestamp);
            const copiedRecord = {
                keyId,
                keyData,
                ...(fingerprint !== undefined ? { fingerprint } : {}),
                ...(timestamp !== undefined ? { timestamp } : {})
            };
            forwardUnknownKeys(entry, APP_STATE_KEY_RECORD_KEYS, copiedRecord);
            copied.push(copiedRecord);
        }
        return copied;
    };
    const copyAppStateCollections = (value) => {
        if (!value || typeof value !== 'object' || isArrayValue(value)) {
            return value;
        }
        // HB-1004 addendum 352: the copy walked every collection
        // and every index entry before normalization judged the
        // caps — 3000 collections cost 3000 version reads and a
        // 20.000-entry index 20.000 value reads inside
        // createClient. Cap each walk at cap+1 (the addendum
        // 319 pattern): one entry past the cap already carries
        // the load path's refusal, so the copy stays bounded
        // and the refusal still fires.
        const entries = [];
        for (const name of hostRead(() => Object.keys(value))) {
            if (entries.length > creds_js_1.MAX_APP_STATE_COLLECTIONS) {
                break;
            }
            const entry = hostRead(() => value[name]);
            if (!entry || typeof entry !== 'object' || isArrayValue(entry)) {
                entries.push([name, entry]);
                continue;
            }
            const record = entry;
            const version = hostRead(() => record.version);
            const hash = hostRead(() => record.hash);
            const indexValueMap = hostRead(() => record.indexValueMap);
            let mapSnapshot = indexValueMap;
            if (indexValueMap && typeof indexValueMap === 'object' && !isArrayValue(indexValueMap)) {
                const mapEntries = [];
                for (const key of hostRead(() => Object.keys(indexValueMap))) {
                    if (mapEntries.length > creds_js_1.MAX_APP_STATE_INDEX_ENTRIES) {
                        break;
                    }
                    mapEntries.push([key, hostRead(() => indexValueMap[key])]);
                }
                mapSnapshot = Object.fromEntries(mapEntries);
            }
            const copiedEntry = { version, hash, indexValueMap: mapSnapshot };
            forwardUnknownKeys(entry, new Set(['version', 'hash', 'indexValueMap']), copiedEntry);
            entries.push([name, copiedEntry]);
        }
        return Object.fromEntries(entries);
    };
    let meSnapshot = me;
    if (me && typeof me === 'object') {
        const meId = hostRead(() => me.id);
        const meName = hostRead(() => me.name);
        const copiedMe = { id: meId, ...(meName !== undefined ? { name: meName } : {}) };
        forwardUnknownKeys(me, new Set(['id', 'name']), copiedMe);
        meSnapshot = copiedMe;
    }
    const snapshot = {
        identityKey: copyPair(identityKey),
        noiseKey: copyPair(noiseKey),
        registrationId,
        ...(meSnapshot !== undefined ? { me: meSnapshot } : {}),
        ...(advSecretKey !== undefined ? { advSecretKey: copyMaterial(advSecretKey) } : {}),
        ...(accountDetails !== undefined ? { accountDetails: copyMaterial(accountDetails) } : {}),
        ...(pairingCode !== undefined ? { pairingCode } : {}),
        ...(pairingEphemeralKeyPair !== undefined
            ? { pairingEphemeralKeyPair: copyPair(pairingEphemeralKeyPair) }
            : {}),
        ...(pairingCodeRef !== undefined ? { pairingCodeRef: copyMaterial(pairingCodeRef) } : {}),
        ...(pairingCodeGeneratedAt !== undefined ? { pairingCodeGeneratedAt } : {}),
        ...(lastAccountSyncTimestamp !== undefined ? { lastAccountSyncTimestamp } : {}),
        ...(lastPropHash !== undefined ? { lastPropHash } : {}),
        ...(appStateSyncKeys !== undefined ? { appStateSyncKeys: copyAppStateSyncKeys(appStateSyncKeys) } : {}),
        ...(appStateCollections !== undefined ? { appStateCollections: copyAppStateCollections(appStateCollections) } : {}),
        ...(companionEncStatic !== undefined ? { companionEncStatic } : {})
    };
    forwardUnknownKeys(raw, new Set([
        'identityKey',
        'noiseKey',
        'registrationId',
        'me',
        'advSecretKey',
        'accountDetails',
        'pairingCode',
        'pairingEphemeralKeyPair',
        'pairingCodeRef',
        'pairingCodeGeneratedAt',
        'lastAccountSyncTimestamp',
        'lastPropHash',
        'appStateSyncKeys',
        'appStateCollections',
        'companionEncStatic'
    ]), snapshot);
    return snapshot;
};
class ClientFacade {
    events = new bus_js_1.TypedBus();
    signal;
    identity = new identity_js_1.IdentityMap();
    url;
    credsStore;
    /** HB-1069: the trusted-contact token manager over the host's auth key/value store, composed only when one was supplied. */
    tcTokenManager;
    /**
     * HB-948 addendum 4: the host's own store object, before
     * the bound-method snapshot above wrapped it — the
     * per-store write-order state keys on THIS identity, so
     * every client over one store shares it.
     */
    credsStoreIdentity;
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
    fireInitQueries;
    announcePresence;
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
            entry.reject(new errors_js_1.SessionError('query-evicted', `query "${(0, safe_render_js_1.sliceWellFormed)(id, 512)}" was evicted by a newer pending query`, {
                id: (0, safe_render_js_1.sliceWellFormed)(id, 512)
            }));
        }
    });
    /**
     * HB-795 addendum 49: one (tag, handler) pair is one
     * registration, refcounted across its live unsubscribe
     * handles (the bus pattern) — a plain Set<handler> let the
     * first owner's unsubscribe delete the second owner's
     * subscription silently.
     */
    nodeHandlers = new Map();
    /** HB-750 addendum 3: the transport whose registration onRegistered already announced — one housekeeping launch per connection. */
    registeredForTransport;
    /** HB-1035 addendum 22: the transport whose server success stanza already arrived — post-login housekeeping launches only behind it, never in the pre-success window. */
    successForTransport;
    reconnectTimer;
    transport;
    transportOffs = [];
    cipher;
    reassembler = this.createReassembler();
    earlyFrames = [];
    earlyFramesBytes = 0;
    /** HB-535 addendum 1: pre-cipher frames the early queue refused this attempt — each one desyncs the transport cipher. */
    earlyFramesDropped = 0;
    /**
     * HB-899 add. 2 (3.0.29 regression): authenticated frames
     * held behind a receive-counter gap, in counter order.
     * Bound to the cipher that authenticated them — a buffer
     * minted by a dead session generation must never route
     * into its successor, so every detach clears it and the
     * drain re-checks the cipher identity per frame.
     */
    gapBuffer = [];
    gapCipher;
    frameWaiter;
    currentCreds;
    credsLoaded = false;
    isOpen = false;
    ended = false;
    /**
     * HB-1035 addendum 23: the session generation ack timers are
     * bound to. Every teardown (transport close, failed attempt,
     * end) advances it, so an ack timer armed by a dead session
     * can never fire its ack into the successor session.
     */
    sessionGeneration = 0;
    /** HB-1026 addenda 3 + 5: pair-device iq results owed to the server once the session opens (the stanzas arrived in the early-frame window), oldest first, bounded by PENDING_PAIR_DEVICE_IQ_LIMIT. */
    pendingPairDeviceIqIds = [];
    /** HB-609 addendum 81: a pair-device stanza was seen on this attempt — switch-back to the scan channel with an empty ref queue is exhaustion, not a wedge. */
    pairDeviceSeen = false;
    /** HB-1053 addendum 1: the server asked for a restart (stream:error 515) — that close spends no attempt budget. */
    serverRestartRequired = false;
    /**
     * HB-1053 addendum 2: consecutive 515 restarts with no
     * stable session between them. The addendum 1 exemption
     * was unbounded — a server answering 515 to every fresh
     * connection looped reconnects forever, budget unspent
     * and backoff reset at every open. Past the burst cap
     * the restart charges like any failed attempt.
     */
    restart515Burst = 0;
    /**
     * HB-813 addendum 5: the transport whose close already
     * spent its one burst step. The burst counts closes,
     * not stanzas — four 515 frames in one chunk charged
     * it four times for a single close and exhausted the
     * cap five closes early.
     */
    restart515CountedTransport;
    /** When the current session opened (monotonic ms, fix1301); a 515 after a stable open starts a fresh burst. */
    sessionOpenedAt = 0;
    /** HB-891 addendum 6: the query whose sendNode call is on the stack — its send failure settles it before the poison close can answer transport-closed. HB-891 addendum 7: a STACK, not a single slot — a re-entrant query sent from inside an outer send (a synchronously delivered stanza whose handler queries) cleared the single slot on its own finally, and the outer query's send failure then settled transport-closed from the poison close instead of send-failed. */
    sendingQueryIds = [];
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
    /** HB-542 addendum 3: a rotation tick already in flight coalesces later ticks instead of queueing mint+upload passes behind it. */
    rotationTickInFlight = false;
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
    /** HB-1023 addendum 3: the one keepalive ping currently outstanding — ticks skip while it is unsettled, so a delayed answer cannot pile up pending pings. The token identity keeps a superseded ping's settle from clearing its successor's mark. */
    keepAlivePingInFlight;
    /** HB-1026: queued pair-device refs awaiting their QR turn; bounded by QR_REF_LIMIT. */
    qrRefs = [];
    /**
     * HB-795 addendum 28: refs already emitted this attempt.
     * The queue dedupe alone forgot a ref the moment emit
     * shifted it out, so a duplicate pair-device re-queued
     * a stale ref and the chain emitted it twice, burning
     * the challenge-reissued budget. Bounded by the same
     * QR_REF_LIMIT as the queue and cleared with it when
     * the chain stops (attempt end); a channel-switch pause
     * keeps it, like the queue.
     */
    qrEmittedRefs = new Set();
    /** HB-721 addendum 11: the ref currently on display and its expiry — a companion-reg-refresh re-renders this ref with the rotated ADV secret instead of consuming the next ref, and the rotation timer keeps the original deadline. Cleared with the chain. */
    activeQrRef;
    activeQrExpiresAt;
    /** HB-1026: QR rotation timer; owned here, stopped on close/end/registered. */
    qrTimer;
    /** HB-609 addendum 146: awaiting-scan deadline while no pair-device has been seen — bounds the wedge where the server never sends one. Cleared with the chain, on pause, and when the witness lands. */
    awaitingScanTimer;
    /** HB-1026: true while a QR chain is cycling, so a duplicate pair-device appends refs instead of starting a second chain. */
    qrChainActive = false;
    /** HB-1033 addendum 1: chain generation — every start/pause/stop bumps it, so an emitNextQr frame that was re-entered by a synchronous listener can tell its chain was superseded and must not arm a timer. */
    qrChainGeneration = 0;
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
    /**
     * HB-1035 addendum 12: the ack settle-bound timers currently
     * armed, owned by this client — end() and a transport close
     * clear every one instead of leaving a timer (and its
     * stanza closure) pending per hanging handler. Capped at
     * MAX_ACK_BOUND_TIMERS so a flood cannot grow the registry
     * without bound.
     */
    ackBoundTimers = new Set();
    /**
     * HB-1035 addendum 13: ack deadlines for stanzas that
     * arrived while the bound-timer registry was at its cap.
     * One shared timer serves the whole queue — it is armed
     * for the earliest outstanding deadline and re-armed as
     * entries settle or fire — so every over-cap stanza keeps
     * the same ACK_SETTLE_BOUND_MS deadline its own timer
     * would have given it, while the timer count stays
     * bounded at cap + 1 however deep the backlog runs.
     * Entries leave on handler settlement (the ack then
     * follows the settlement verdict, ACK_DECLINED included)
     * or when their deadline fires the transport-receipt ack.
     */
    ackOverflowEntries = new Set();
    ackOverflowTimer;
    /**
     * HB-1035 addendum 11: dirty marks are answered one at a
     * time per type — two account_sync marks racing read the
     * same previous mark and persisted out of order. The map
     * holds at most the two recorded types; a settled link
     * removes itself.
     */
    dirtyMarkChains = new Map();
    /**
     * HB-1035 addendum 11: monotonic time of the last
     * dirty-groups participating fetch; marks repeating
     * inside the coalesce window share that fetch and its
     * clean instead of each amplifying into a full fetch
     * plus a clean. A failed fetch re-arms it so the
     * server's next mark retries. fix1360 (HB-1035
     * addendum 48): the window is a duration, so it is
     * measured on the monotonic clock — a backward
     * wall-clock jump used to read a second dirty mark as
     * still inside the window and coalesce its sync away,
     * a forward jump split a legitimate coalesce. The
     * re-armed sentinel is -Infinity, never 0: a monotonic
     * 0 sits inside the window for the first 30 s of
     * process life.
     */
    dirtyGroupsFetchedMonoAt = Number.NEGATIVE_INFINITY;
    /**
     * HB-1035 addendum 36: monotonic time of the last
     * dirty-communities participating fetch; marks
     * repeating inside the groups coalesce window
     * fold into it, like the groups window.
     */
    dirtyCommunitiesFetchedMonoAt = Number.NEGATIVE_INFINITY;
    /**
     * HB-1035 addendum 44: a groups/communities mark that
     * arrives while its participating fetch is still
     * running names a change the in-flight snapshot
     * predates — the coalesce window (anchored at the
     * fetch start) folded its queued link into that
     * snapshot and the clean vouched for a sync the
     * host never received. The in-flight flags mark
     * the running fetch; a mark landing inside it
     * arms one follow-up fetch after the clean.
     * Marks repeating after a fetch still coalesce
     * inside the window (addendum 11).
     */
    dirtyGroupsFetchInFlight = false;
    dirtyGroupsRefetchPending = false;
    dirtyCommunitiesFetchInFlight = false;
    dirtyCommunitiesRefetchPending = false;
    /**
     * HB-1035 addendum 14 (3.0.22): dirty-mark types with a
     * chain link already queued but not yet started. A mark
     * arriving while its type sits here coalesces into that
     * link instead of appending another — the per-type chain
     * holds at most one running and one queued link however
     * fast marks arrive (invariant A), where N identical
     * account_sync marks used to serialize N cleans.
     */
    dirtyMarkQueued = new Set();
    /** HB-1035 addendum 14 (3.0.22): the newest account_sync mark seen on this connection; a queued link answers this mark, not the one that queued it. */
    dirtyAccountSyncLatestMark;
    /** HB-1035 addendum 14 (3.0.22): the newest account_sync mark a completed clean already vouched for, and when — an identical replay inside the coalesce window draws no second clean. */
    dirtyAccountSyncCleanedMark;
    /** fix1360: monotonic twin of the groups window above. */
    dirtyAccountSyncCleanedMonoAt = Number.NEGATIVE_INFINITY;
    /**
     * HB-1035 addendum 14 (facet 5): ib stanzas that arrived
     * after the handshake cipher existed but before the session
     * opened (the early-frame window). They are queued — never
     * processed pre-open, never dropped — and replayed once the
     * session opens, in arrival order. Bounded: past the cap
     * the newest stanza is dropped, so the first establishment
     * signals (offline_preview, the first dirty marks) are the
     * ones replayed. Cleared with the connection that carried
     * them (close, failed attempt, end).
     */
    preOpenIbQueue = [];
    /** HB-734 addendum 1: retained bytes of preOpenIbQueue, against PRE_OPEN_IB_MAX_BYTES. */
    preOpenIbBytes = 0;
    /**
     * HB-1035 addendum 14 (facet 4): the presence name last
     * announced on this connection ('' for an unnamed
     * announcement); undefined until the first announcement.
     * A creds change that moves the name re-announces.
     */
    announcedPresenceName;
    /**
     * HB-1035 addendum 14 (facet 3): the core app-state
     * patcher, built lazily on the first resync and disposed
     * at end(). Its key/state provider reads the live creds,
     * so a key share landing mid-session is picked up without
     * rebuilding it.
     */
    appStatePatcher;
    /**
     * HB-1035 addendum 45: the media service backing the
     * patcher's external-snapshot downloads, built with
     * the patcher and disposed beside it at end().
     */
    snapshotMediaService;
    /** HB-1035 addendum 14: the single-flight resync run; triggers arriving mid-run queue one more pass. */
    appStateResyncInFlight;
    appStateResyncQueued = false;
    /** HB-1035 addendum 26: subscribers for app-state key requests (SessionPort.onAppStateKeyRequest). */
    /** HB-676 addendum 152: refcounted registrations — a repeat subscription holds one more reference and leaves only at its last unsubscribe, like onNode (HB-795 addendum 49). */
    appStateKeyRequestHandlers = new Map();
    /** HB-1035 addenda 35/36: subscribers for core participating results (SessionPort.onParticipatingSync). */
    /** HB-676 addendum 152: refcounted registrations, mirroring appStateKeyRequestHandlers. */
    participatingSyncHandlers = new Map();
    /** HB-1035 addendum 26: keyIds (base64) already requested this session — one request per id until its share lands. */
    appStateKeyRequested = new Set();
    /**
     * HB-561 addendum 2: (chat, participant, id) keys whose
     * delivery-receipt handoff failed on this session and
     * whose stanza ack is still outstanding (addendum 3,
     * fix1249: the key is chat-namespaced, never the bare
     * id). The ack decision consults this set: a stanza
     * whose receipt never left must not be acked, or the
     * server never redelivers and the receipt is lost for
     * good (the HB-561 redelivery premise never fires).
     * A successful receipt handoff for the key clears it.
     */
    receiptHandoffFailed = new Set();
    /** HB-1035 addendum 14: bumped on close/end so a resync settling after its connection died persists and emits nothing. */
    appStateResyncGeneration = 0;
    /** HB-1026: structured close the server asked for (failure/stream:error/QR exhaustion), consumed by onTransportClosed so the host sees the real code/reason. */
    pendingServerClose;
    /** Monotonic stamp of the last inbound transport data on the attached transport (HB-1023 liveness; HB-1004 addendum 331: elapsed time, never wall time — a forward wall-clock jump aged the stamp past the threshold and closed a healthy session). */
    lastInboundMonoAt = 0;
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
    /**
     * HB-676 addendum 199 (fix1944): a transport whose
     * close/dispose ack refused teardown twice is retained
     * here so a later end() retries the teardown instead of
     * resolving over a live transport the client already
     * detached. Cleared when a teardown attempt starts.
     */
    pendingTeardownTransport;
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
    // HB-732 addendum 2 + HB-948 addendum 4: credential-store
    // saves serialize on the per-store chain in StoreSaveState
    // (shared across clients of one store), not a per-client
    // chain — see issueStoreSave.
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
        // HB-975 addendum 29: an array is not an options record,
        // and present-but-invalid fields below are refused rather
        // than silently defaulted.
        if (!options || typeof options !== 'object' || isArrayValue(options)) {
            throw new errors_js_1.ConfigError('bad-client-options', 'createClient requires a non-empty url');
        }
        // HB-729 addendum 23: a typo'd option key used to drop
        // silently — `reconnect:{enable:false}` left reconnect
        // armed, a `qrTimeoutMS` pin vanished. Unknown keys
        // refuse up front, nested reconnect/backoff included;
        // the enumerations are guarded against throwing traps.
        rejectUnknownClientKeys(options, CLIENT_OPTION_KEYS, 'createClient options');
        // HB-1004 add. 5/14: read every option once into a local,
        // validate that local, and store a snapshot of it. Getters
        // answering validly for validation and differently for the
        // assignment (url -> '', credsStore -> {}) used to defeat
        // construction validation, and live options/headers/bytes/
        // payloadOptions/backoff objects mutated between reconnects
        // rewrote a client already in service.
        const url = hostRead(() => options.url);
        const credsStoreOption = hostRead(() => options.credsStore);
        const tcTokenStoreOption = hostRead(() => options.tcTokenStore);
        const initialCredsOption = hostRead(() => options.initialCreds);
        const signalProviderOption = hostRead(() => options.signalProvider);
        const transportFactoryOption = hostRead(() => options.transportFactory);
        const headersOption = hostRead(() => options.headers);
        const routingInfoOption = hostRead(() => options.routingInfo);
        const payloadOptionsOption = hostRead(() => options.payloadOptions);
        const fetchLatestVersionOption = hostRead(() => options.fetchLatestVersion);
        const pairingModeOption = hostRead(() => options.pairingMode);
        const pairingCodeTimeoutMsOption = hostRead(() => options.pairingCodeTimeoutMs);
        const qrTimeoutMsOption = hostRead(() => options.qrTimeoutMs);
        const connectTimeoutMsOption = hostRead(() => options.connectTimeoutMs);
        const credsLoadTimeoutMsOption = hostRead(() => options.credsLoadTimeoutMs);
        const sendTimeoutMsOption = hostRead(() => options.sendTimeoutMs);
        const keepAliveIntervalMsOption = hostRead(() => options.keepAliveIntervalMs);
        const fireInitQueriesOption = hostRead(() => options.fireInitQueries);
        const announcePresenceOption = hostRead(() => options.announcePresence);
        const partialFrameTimeoutMsOption = hostRead(() => options.partialFrameTimeoutMs);
        const signedPreKeyRotationMsOption = hostRead(() => options.signedPreKeyRotationMs);
        const prewarmDelayMsOption = hostRead(() => options.prewarmDelayMs);
        const flushTimeoutMsOption = hostRead(() => options.flushTimeoutMs);
        const reconnectOption = hostRead(() => options.reconnect);
        const certRootPublicKeyOption = hostRead(() => options.certRootPublicKey);
        const certRootSerialOption = hostRead(() => options.certRootSerial);
        const certNowSecondsOption = hostRead(() => options.certNowSeconds);
        // HB-1018 addendum 7: a whitespace-only (or whitespace-bearing)
        // url is no address — it used to pass the length-only guard and
        // fail later as an opaque connect error.
        // HB-982 addendum 34: the url is length-capped too — a
        // 100,000-character url constructed cleanly and rode into
        // every connect attempt verbatim.
        // HB-1018 addendum 59: a lone surrogate (or a C0/DEL
        // control) in the url is not an address either — it rode
        // verbatim into every connect attempt and the transport
        // mangled or refused it opaquely.
        if (typeof url !== 'string' || url.length > MAX_CLIENT_URL_LENGTH || url.trim().length === 0 || /[\s\u0000-\u001f\u007f]/.test(url) || (0, safe_render_js_1.hasLoneSurrogate)(url)) {
            throw new errors_js_1.ConfigError('bad-client-options', 'createClient requires a non-empty url within the length cap');
        }
        // HB-982 addendum 146: the scheme is part of the
        // construction contract — an http: (or unparseable)
        // url constructed cleanly and the default factory
        // rebuilt the transport per attempt, so the
        // WsTransport bad-options refusal landed inside the
        // budgeted connect path and burned the pairing
        // budget to failed+cooldown on a configuration that
        // can never connect. Only ws:/wss: can ever open.
        let parsedClientUrl;
        try {
            parsedClientUrl = new URL(url);
        }
        catch {
            throw new errors_js_1.ConfigError('bad-client-options', 'createClient requires a parseable ws: or wss: url');
        }
        if (parsedClientUrl.protocol !== 'ws:' && parsedClientUrl.protocol !== 'wss:') {
            throw new errors_js_1.ConfigError('bad-client-options', 'createClient requires a ws: or wss: url');
        }
        this.url = url;
        if (credsStoreOption !== undefined) {
            const store = credsStoreOption;
            const load = hostRead(() => (store && typeof store === 'object' ? store.load : undefined), 'invalid-creds-store');
            const save = hostRead(() => (store && typeof store === 'object' ? store.save : undefined), 'invalid-creds-store');
            const clear = hostRead(() => (store && typeof store === 'object' ? store.clear : undefined), 'invalid-creds-store');
            const loadPairingWindow = hostRead(() => (store && typeof store === 'object' ? store.loadPairingWindow : undefined), 'invalid-creds-store');
            const savePairingWindow = hostRead(() => (store && typeof store === 'object' ? store.savePairingWindow : undefined), 'invalid-creds-store');
            const clearPairingWindow = hostRead(() => (store && typeof store === 'object' ? store.clearPairingWindow : undefined), 'invalid-creds-store');
            // HB-1004 addendum 250: the method verdicts probe
            // liveness — a revoked callable Proxy is a dead
            // method wearing a function's typeof.
            if (isArrayValue(store) ||
                // fix2264 (HB-676 addendum 263): a lawful store
                // beside a definitive refusal field is a
                // foundation declared failed — it takes the
                // same config verdict as the error-only store.
                !isVoidOrObjectAck(store) ||
                typeof load !== 'function' ||
                !isLiveFunction(load) ||
                hasDefinitiveFields(load) ||
                typeof save !== 'function' ||
                !isLiveFunction(save) ||
                hasDefinitiveFields(save) ||
                (clear !== undefined && (!isLiveFunction(clear) || hasDefinitiveFields(clear))) ||
                // fix2443 same-class: the pairing-window methods
                // take the load/save/clear judgement beside them.
                (loadPairingWindow !== undefined && (!isLiveFunction(loadPairingWindow) || hasDefinitiveFields(loadPairingWindow))) ||
                (savePairingWindow !== undefined && (!isLiveFunction(savePairingWindow) || hasDefinitiveFields(savePairingWindow))) ||
                (clearPairingWindow !== undefined && (!isLiveFunction(clearPairingWindow) || hasDefinitiveFields(clearPairingWindow)))) {
                throw new errors_js_1.ConfigError('invalid-creds-store', 'createClient credsStore must be a CredsStore with load/save functions');
            }
            this.credsStoreIdentity = store;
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
            this.credsStoreIdentity = this.credsStore;
        }
        // Snapshot seed creds at construction (HB-1004 add. 5): the
        // stored copy is ours, so later mutation of the caller's raw
        // object (or its key bytes) cannot change the identity we
        // connect with. Normalization itself stays on the load path
        // (HB-567): an invalid seed must fail connect attempts and
        // consume the attempt budget, not throw at construction.
        this.initialCreds = initialCredsOption === undefined ? undefined : snapshotRawCredentials(initialCredsOption);
        if (signalProviderOption !== undefined) {
            // fix2443 (HB-676 addendum 269): a provider carrying
            // a definitive failure field is a foundation
            // declared failed, like the credsStore beside it —
            // it takes the same config verdict as the
            // error-only provider.
            if (typeof signalProviderOption !== 'object' || signalProviderOption === null || isArrayValue(signalProviderOption) || hasDefinitiveFields(signalProviderOption)) {
                throw new errors_js_1.ConfigError('bad-client-options', 'createClient signalProvider must be a signal provider object when supplied');
            }
            // HB-789 addendum 4: an object-shaped but dead
            // provider ({}, a revoked Proxy) passed the shape
            // check above and then failed every handshake as
            // prekey-bundle-failed, burning the pairing budget
            // to failed+cooldown on a configuration that can
            // never connect. The provider's method surface is
            // part of the construction contract, like the
            // credsStore/transportFactory liveness verdicts
            // beside it: every required method must read as a
            // live function through hostRead (a revoked
            // provider's reads throw into the same structured
            // refusal), and the optional holder surface, when
            // present, must be live too.
            const SIGNAL_PROVIDER_METHODS = [
                'identityKeyPair',
                'registrationId',
                'generatePreKeys',
                'generateSignedPreKey',
                'ownPreKeyBundle',
                'processPeerBundle',
                'resetPeer',
                'peerSessionInfo',
                'encryptForPeer',
                'decryptFromPeer',
                'createGroupSession',
                'rotateGroupSession',
                'processGroupDistribution',
                'encryptForGroup',
                'decryptFromGroup'
            ];
            const providerRecord = signalProviderOption;
            const providerKind = hostRead(() => providerRecord['kind']);
            if (typeof providerKind !== 'string' || providerKind.length === 0) {
                throw new errors_js_1.ConfigError('bad-client-options', 'createClient signalProvider must carry a kind string and the signal provider methods');
            }
            for (const method of SIGNAL_PROVIDER_METHODS) {
                const slot = hostRead(() => providerRecord[method]);
                // fix2443: a method carrying a definitive
                // failure field is a method stated failed.
                if (!isLiveFunction(slot) || hasDefinitiveFields(slot)) {
                    throw new errors_js_1.ConfigError('bad-client-options', `createClient signalProvider.${method} must be a function`, { method });
                }
            }
            for (const method of ['loadGroupSenderKeyHolders', 'saveGroupSenderKeyHolders']) {
                const slot = hostRead(() => providerRecord[method]);
                if (slot !== undefined && (!isLiveFunction(slot) || hasDefinitiveFields(slot))) {
                    throw new errors_js_1.ConfigError('bad-client-options', `createClient signalProvider.${method} must be a function when supplied`, { method });
                }
            }
            this.signal = signalProviderOption;
            this.ownedSignalProvider = undefined;
        }
        else {
            const provider = new index_js_2.EngineSignalProvider();
            this.signal = provider;
            this.ownedSignalProvider = provider;
        }
        // HB-1069: compose the trusted-contact token manager
        // over the host's auth key/value store when one was
        // supplied — issuance rides this client's session
        // query, and the storage/issuance JID resolution
        // follows the identity map (storage keyed by the LID
        // form when a pair is known; issuance addressed to
        // the PN form unless the manager is told otherwise).
        // The manager's own construction verdicts are config
        // verdicts here: a store without live get/set slots
        // refuses at construction instead of failing the
        // first send's attach read. Without a store the
        // manager stays absent and the port surface answers
        // undefined/false — the pre-tc-token behaviour.
        if (tcTokenStoreOption !== undefined) {
            // fix2264: see the credsStore judgement above.
            if (!isVoidOrObjectAck(tcTokenStoreOption)) {
                throw new errors_js_1.ConfigError('bad-client-options', 'createClient tcTokenStore must be an auth key/value store with get and set functions');
            }
            // fix2322: the store's get/set methods take the
            // client-domain judgement here — the manager below
            // reads error: 0 / [] as no-data, so a method stated
            // failed in this domain would otherwise be bound.
            const tcTokenGet = hostRead(() => tcTokenStoreOption && typeof tcTokenStoreOption === 'object' ? tcTokenStoreOption.get : undefined);
            const tcTokenSet = hostRead(() => tcTokenStoreOption && typeof tcTokenStoreOption === 'object' ? tcTokenStoreOption.set : undefined);
            if (hasDefinitiveFields(tcTokenGet) || hasDefinitiveFields(tcTokenSet)) {
                throw new errors_js_1.ConfigError('bad-client-options', 'createClient tcTokenStore must be an auth key/value store with get and set functions');
            }
            try {
                this.tcTokenManager = new chats_js_1.TcTokenManager({
                    store: tcTokenStoreOption,
                    query: (node) => this.query(node),
                    resolveStorageJid: (jid) => this.identity.lidFor(jid) ?? jid,
                    resolveIssuanceJid: (jid, issueToLid) => (issueToLid ? this.identity.lidFor(jid) : this.identity.pnFor(jid)) ?? jid
                });
            }
            catch (error) {
                if (error instanceof errors_js_1.ConfigError) {
                    throw error;
                }
                throw new errors_js_1.ConfigError('bad-client-options', 'createClient tcTokenStore must be an auth key/value store with get and set functions');
            }
        }
        // HB-982 addendum 48: headers are validated and capped at
        // construction (the WsTransport budgets) — an unbounded
        // header record constructed cleanly and rode into every
        // reconnect's upgrade request whole.
        if (headersOption !== undefined && (typeof headersOption !== 'object' || headersOption === null || isArrayValue(headersOption))) {
            throw new errors_js_1.ConfigError('bad-client-options', 'createClient headers must be a record of header name/value strings when supplied');
        }
        let headersSnapshot;
        try {
            // The caller record is snapshotted under the caps
            // FIRST (a spread would materialise it whole before
            // any cap ran); the default Origin then rides in the
            // same validated snapshot, so the transport's header
            // cap counts exactly what will be sent.
            const callerHeaders = (0, ws_transport_js_1.snapshotWsHeaders)(headersOption ?? {});
            headersSnapshot = (0, ws_transport_js_1.snapshotWsHeaders)({ Origin: DEFAULT_WS_ORIGIN, ...callerHeaders });
        }
        catch {
            throw new errors_js_1.ConfigError('bad-client-options', 'createClient headers must carry bounded name/value strings within the header caps');
        }
        // fix2322: a factory carrying a definitive failure
        // field is a factory stated failed.
        if (transportFactoryOption !== undefined && (!isLiveFunction(transportFactoryOption) || hasDefinitiveFields(transportFactoryOption))) {
            throw new errors_js_1.ConfigError('bad-client-options', 'createClient transportFactory must be a function when supplied');
        }
        // fix1816 (HB-775 addendum 16): a method factory runs with
        // the host options as `this`, not the client.
        this.transportFactory =
            transportFactoryOption !== undefined
                ? (transportUrl) => transportFactoryOption.call(options, transportUrl)
                : (transportUrl) => new ws_transport_js_1.WsTransport({
                    url: transportUrl,
                    headers: headersSnapshot,
                    keepAliveMs: this.keepAliveIntervalMs,
                    ...(this.connectTimeoutMs !== undefined ? { connectTimeoutMs: this.connectTimeoutMs } : {}),
                    ...(this.partialFrameTimeoutMs !== undefined ? { partialFrameTimeoutMs: this.partialFrameTimeoutMs } : {})
                });
        // HB-1004 addendum 248: a revoked or Proxy-wrapped view
        // takes the same structured refusal as a non-view — the
        // raw instanceof/Buffer.from pair escaped TypeError.
        // fix2264: routing/cert-root bytes beside a definitive
        // refusal field take the same config verdict.
        if (routingInfoOption !== undefined && (!isByteArray(routingInfoOption) || bundleByteLength(routingInfoOption) < 0 || !isVoidOrObjectAck(routingInfoOption))) {
            throw new errors_js_1.ConfigError('bad-client-options', 'createClient routingInfo must be a Uint8Array when supplied');
        }
        // HB-982 addendum 143: the routed stream intro declares
        // the routing length in 3 bytes (the noise layer's
        // MAX_WIRE_LENGTH), so a longer blob can never frame —
        // it used to construct cleanly and fail as
        // session/bad-routing-info inside the handshake,
        // after the transport connected, burning pairing
        // attempts on permanent config. Refuse it here.
        if (routingInfoOption !== undefined && bundleByteLength(routingInfoOption) > MAX_ROUTING_INFO_LENGTH) {
            throw new errors_js_1.ConfigError('bad-client-options', `createClient routingInfo of ${bundleByteLength(routingInfoOption)} bytes exceeds the 24-bit stream intro length`, {
                length: bundleByteLength(routingInfoOption)
            });
        }
        this.routingInfo =
            routingInfoOption !== undefined ? Buffer.from(bundleIntrinsicSubarray(routingInfoOption, 0, bundleByteLength(routingInfoOption))) : routingInfoOption;
        this.payloadOptions = (0, payload_js_1.snapshotClientPayloadOptions)(payloadOptionsOption === undefined ? {} : payloadOptionsOption);
        // fix2067 (HB-872 addendum 4): validate the option's
        // liveness before wrapping it — the wrapper is a live
        // function, so a string/revoked option passed the
        // resolver's gate and its .call throw was swallowed by
        // the floor degradation, killing auto-catch silently.
        // fix2322: a version fetch carrying a definitive
        // failure field is a fetch stated failed.
        if (fetchLatestVersionOption !== undefined && (!isLiveFunction(fetchLatestVersionOption) || hasDefinitiveFields(fetchLatestVersionOption))) {
            throw new errors_js_1.ConfigError('bad-client-options', 'createClient fetchLatestVersion must be a function when supplied');
        }
        this.versionResolver = (0, wa_version_js_1.createConnectVersionResolver)(fetchLatestVersionOption !== undefined
            ? { fetchLatest: () => fetchLatestVersionOption.call(options) }
            : {});
        if (pairingModeOption !== undefined && pairingModeOption !== 'scan' && pairingModeOption !== 'code') {
            throw new errors_js_1.ConfigError('bad-pairing-mode', `pairingMode must be "scan" or "code", got ${(0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(pairingModeOption), 512)}`);
        }
        this.pairingMode = pairingModeOption ?? 'scan';
        this.connectTimeoutMs = sanitizeBoundTimeoutMs(connectTimeoutMsOption);
        this.partialFrameTimeoutMs = sanitizePartialFrameTimeoutMs(partialFrameTimeoutMsOption);
        this.credsLoadTimeoutMs = sanitizeBoundTimeoutMs(credsLoadTimeoutMsOption) ?? DEFAULT_CREDS_LOAD_TIMEOUT_MS;
        this.sendTimeoutMs = sanitizeBoundTimeoutMs(sendTimeoutMsOption) ?? DEFAULT_SEND_TIMEOUT_MS;
        this.keepAliveIntervalMs = sanitizeKeepAliveMs(keepAliveIntervalMsOption);
        // HB-729 addendum 45: a non-boolean fireInitQueries
        // ('false' from an env/JSON config, 0) used to coerce
        // silently to true through the `!== false` read — the
        // init queries fired anyway, the opposite of the
        // host's intent. The boolean verdict is explicit,
        // like reconnect.enabled beside it.
        if (fireInitQueriesOption !== undefined && typeof fireInitQueriesOption !== 'boolean') {
            throw new errors_js_1.ConfigError('bad-client-options', `fireInitQueries must be a boolean, got ${typeof fireInitQueriesOption}`);
        }
        this.fireInitQueries = fireInitQueriesOption ?? true;
        if (announcePresenceOption !== undefined && typeof announcePresenceOption !== 'boolean') {
            throw new errors_js_1.ConfigError('bad-client-options', `announcePresence must be a boolean, got ${typeof announcePresenceOption}`);
        }
        this.announcePresence = announcePresenceOption ?? true;
        this.signedPreKeyRotationMs = sanitizeRotationMs(signedPreKeyRotationMsOption);
        this.prewarmDelayMs = sanitizePrewarmDelayMs(prewarmDelayMsOption);
        this.flushTimeoutMs = sanitizeFlushTimeout(flushTimeoutMsOption);
        // HB-729 addendum 7: a non-object reconnect (the string
        // 'false' from an env/JSON config) fell through to
        // enabled=undefined and the ?? true below re-enabled
        // reconnect the host meant to switch off. Only an
        // options object or absence is a reconnect setting.
        if (reconnectOption !== undefined && (typeof reconnectOption !== 'object' || reconnectOption === null || isArrayValue(reconnectOption))) {
            throw new errors_js_1.ConfigError('bad-client-options', `reconnect must be an options object, got ${typeof reconnectOption}`);
        }
        if (reconnectOption !== undefined) {
            rejectUnknownClientKeys(reconnectOption, CLIENT_RECONNECT_KEYS, 'createClient reconnect options');
        }
        const reconnectEnabledOption = hostRead(() => (reconnectOption && typeof reconnectOption === 'object' ? reconnectOption.enabled : undefined));
        const reconnectBackoffOption = hostRead(() => (reconnectOption && typeof reconnectOption === 'object' ? reconnectOption.backoff : undefined));
        if (reconnectBackoffOption !== undefined &&
            (typeof reconnectBackoffOption !== 'object' || reconnectBackoffOption === null || isArrayValue(reconnectBackoffOption))) {
            throw new errors_js_1.ConfigError('bad-client-options', 'reconnect.backoff must be a backoff options object when supplied');
        }
        if (reconnectBackoffOption !== undefined) {
            rejectUnknownClientKeys(reconnectBackoffOption, CLIENT_BACKOFF_KEYS, 'createClient reconnect.backoff options');
        }
        const reconnectBaseMs = hostRead(() => (reconnectBackoffOption && typeof reconnectBackoffOption === 'object' ? reconnectBackoffOption.baseMs : undefined));
        const reconnectFactor = hostRead(() => (reconnectBackoffOption && typeof reconnectBackoffOption === 'object' ? reconnectBackoffOption.factor : undefined));
        const reconnectMaxMs = hostRead(() => (reconnectBackoffOption && typeof reconnectBackoffOption === 'object' ? reconnectBackoffOption.maxMs : undefined));
        const reconnectBackoff = {
            ...(reconnectBaseMs !== undefined ? { baseMs: reconnectBaseMs } : {}),
            ...(reconnectFactor !== undefined ? { factor: reconnectFactor } : {}),
            ...(reconnectMaxMs !== undefined ? { maxMs: reconnectMaxMs } : {})
        };
        if (reconnectEnabledOption !== undefined && typeof reconnectEnabledOption !== 'boolean') {
            throw new errors_js_1.ConfigError('bad-client-options', `reconnect.enabled must be a boolean, got ${typeof reconnectEnabledOption}`);
        }
        this.reconnectEnabled = reconnectEnabledOption ?? true;
        // HB-982 addendum 145: the root key length is part
        // of the construction contract, like the serial and
        // clock beside it — a key that is not 32 bytes can
        // never handshake, and refusing it only inside the
        // Noise initiator burned the pairing budget on a
        // permanently invalid configuration.
        if (certRootPublicKeyOption !== undefined && (!isByteArray(certRootPublicKeyOption) || bundleByteLength(certRootPublicKeyOption) !== 32 || !isVoidOrObjectAck(certRootPublicKeyOption))) {
            throw new errors_js_1.ConfigError('bad-client-options', 'createClient certRootPublicKey must be a 32-byte Uint8Array when supplied');
        }
        if (certRootSerialOption !== undefined && (!Number.isSafeInteger(certRootSerialOption) || certRootSerialOption < 0)) {
            throw new errors_js_1.ConfigError('bad-client-options', 'createClient certRootSerial must be a non-negative safe integer when supplied');
        }
        // HB-974 addendum 53: the cert clock takes the
        // epoch-seconds domain — 0 used to pass this guard and
        // disable certificate expiry at verify time.
        if (certNowSecondsOption !== undefined && (!Number.isSafeInteger(certNowSecondsOption) || certNowSecondsOption < 1 || certNowSecondsOption > 4_102_444_800)) {
            throw new errors_js_1.ConfigError('bad-client-options', 'createClient certNowSeconds must be epoch seconds in [1, 4102444800] when supplied');
        }
        this.certRootPublicKey =
            certRootPublicKeyOption !== undefined
                ? Buffer.from(bundleIntrinsicSubarray(certRootPublicKeyOption, 0, bundleByteLength(certRootPublicKeyOption)))
                : certRootPublicKeyOption;
        this.certRootSerial = certRootSerialOption;
        this.certNowSeconds = certNowSecondsOption;
        this.pairingCodeTimeoutMs = (0, pairing_code_js_1.sanitizePairingCodeTimeoutMs)(pairingCodeTimeoutMsOption);
        this.qrTimeoutMs = sanitizeQrTimeoutMs(qrTimeoutMsOption);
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
                // HB-948 addendum 4: the manager's saves ride
                // the same per-store chain as this client's —
                // a manager write landing late must not
                // regress the store past a newer client save
                // (or the reverse).
                saveCreds: (creds) => this.issueStoreSave((0, creds_js_1.snapshotCredentials)(creds)),
                // HB-1050 addendum 2: a rollback that persisted
                // announces the restored set — without it the
                // host's last creds event could name a set the
                // rollback already replaced.
                onCredsRestored: (creds) => {
                    if (!this.ended && this.currentCreds !== undefined && (0, creds_js_1.sameCredentialsSnapshot)(this.currentCreds, creds)) {
                        this.events.emit('creds', { creds: publicCredsView(this.currentCreds) });
                    }
                },
                // HB-1028 addendum 2: the real issuance path
                // counts against the machine's reissue budget
                // — it never dispatched challenge-reissued,
                // so the spec Bagian 10 cap (initial + 3)
                // bound only supplyChallenge and a
                // request→cancel loop issued codes and
                // companion-hello queries without bound.
                // The dispatch runs at the manager's
                // issuance gate, before the query leaves;
                // a spent budget refuses structured there.
                onCodeIssuing: () => {
                    // Charge the code channel's reissue budget
                    // kind-explicitly, without a transition: a
                    // pairingState listener may already have
                    // switched the machine back to the scan
                    // channel during this request (HB-609
                    // addendum 120), and the in-flight issuance
                    // still belongs to the code channel — its
                    // failure charges the attempt budget from
                    // whichever channel the machine sits in. A
                    // spent budget throws here, before any
                    // companion-hello query leaves.
                    this.machine.chargeChallengeReissue('code');
                },
                onCodeIssuanceRefused: () => {
                    // The server definitively refused the
                    // issuance: nothing was emitted, so the
                    // gate's charge refunds and repeated
                    // refusals charge the attempt budget
                    // (HB-609 addendum 120) instead of wedging
                    // the attempt on a spent reissue budget.
                    this.machine.refundChallengeReissue('code');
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
            this.handleCompanionRegRefresh(node);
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
    /**
     * HB-561 addendum 3 (fix1249): the handoff mark key —
     * message ids are namespaced per chat (and per sender
     * inside a group), so the mark keys on the chat the
     * receipt names (`to`) plus its participant, matching
     * the inbound stanza's `from`/`participant` at the ack
     * decision. Device suffixes strip on both sites, so a
     * device-form spelling meets its primary form. Keying
     * on the id alone let another chat's successful
     * receipt clear this chat's failure mark, and the ack
     * sealed the lost receipt.
     */
    receiptHandoffKey(chat, participant, id) {
        const stripDevice = (jid) => {
            if (jid === undefined || jid.length === 0) {
                return '';
            }
            const at = jid.lastIndexOf('@');
            if (at <= 0) {
                return jid;
            }
            const user = jid.slice(0, at).split(':')[0];
            return `${user}@${jid.slice(at + 1).toLowerCase()}`;
        };
        return JSON.stringify([stripDevice(chat), stripDevice(participant), id]);
    }
    /**
     * HB-561 addendum 4 (fix1288): every handoff key one
     * (chat, participant, id) can stand under — the
     * participant's own spelling, the stanza's
     * participant_alt spelling, and each spelling's
     * linked LID/PN form from the identity map. A group
     * recovery receipt names the CANONICAL participant
     * while the stanza arrived under the raw form, so a
     * mark recorded under one form was invisible to an
     * ack decision keying on the other, and the ack
     * sealed the lost receipt exactly as the
     * participant-less key did before addendum 3. The
     * first key is the exact spelling's own.
     */
    receiptHandoffKeys(chat, participant, participantAlt, id) {
        const forms = new Set();
        const addForm = (jid) => {
            if (jid !== undefined && jid.length > 0) {
                forms.add(jid);
            }
        };
        addForm(participant);
        addForm(participantAlt);
        for (const form of [...forms]) {
            try {
                addForm(this.identity.lidFor(form));
            }
            catch {
                // An unreadable link answer contributes no form.
            }
            try {
                addForm(this.identity.pnFor(form));
            }
            catch {
                // An unreadable link answer contributes no form.
            }
        }
        const keys = [...forms].map((form) => this.receiptHandoffKey(chat, form, id));
        return keys.length > 0 ? keys : [this.receiptHandoffKey(chat, participant, id)];
    }
    /**
     * HB-561 addendum 2: record one receipt handoff outcome
     * against its (chat, participant, id) key. A failure
     * stands until the stanza's ack decision consumes it
     * (declining the ack so the server redelivers and the
     * receipt retries) or a successful handoff for the
     * same key clears it; the set is capped FIFO and
     * cleared with the session.
     * HB-561 addendum 4 (fix1288): a successful handoff
     * clears the mark under every linked participant
     * form, so a failure recorded under the canonical
     * spelling does not outlive the retry that landed
     * under the raw one.
     */
    noteReceiptHandoff(receiptKeys, handedOff) {
        if (receiptKeys === undefined || receiptKeys.length === 0) {
            return;
        }
        if (handedOff) {
            for (const key of receiptKeys) {
                this.receiptHandoffFailed.delete(key);
            }
            return;
        }
        if (this.receiptHandoffFailed.size >= MAX_RECEIPT_HANDOFF_FAILURES) {
            const oldest = this.receiptHandoffFailed.values().next().value;
            if (oldest !== undefined) {
                this.receiptHandoffFailed.delete(oldest);
            }
        }
        this.receiptHandoffFailed.add(receiptKeys[0]);
    }
    /**
     * The handoff keys one outbound receipt stanza records
     * under (HB-561 addendum 5, fix1573): the receipt's
     * `to` is the chat the inbound stanza's `from` named,
     * its participant the stanza's participant. Shared by
     * sendNode and sendNodeTracked so both send paths
     * record the same mark.
     */
    receiptHandoffKeysOf(node) {
        let receiptId;
        try {
            receiptId = node.tag === 'receipt' && typeof node.attrs?.id === 'string' && node.attrs.id.length > 0 ? node.attrs.id : undefined;
        }
        catch {
            receiptId = undefined;
        }
        if (receiptId === undefined) {
            return undefined;
        }
        let receiptChat;
        let receiptParticipant;
        try {
            receiptChat = typeof node.attrs?.to === 'string' && node.attrs.to.length > 0 ? node.attrs.to : undefined;
            receiptParticipant = typeof node.attrs?.participant === 'string' && node.attrs.participant.length > 0 ? node.attrs.participant : undefined;
        }
        catch {
            receiptChat = undefined;
            receiptParticipant = undefined;
        }
        return this.receiptHandoffKeys(receiptChat, receiptParticipant, undefined, receiptId);
    }
    /**
     * Consume the receipt-handoff failure mark one inbound
     * stanza's ack decision answers for (HB-561 addenda
     * 2-4): the mark is deleted under every linked
     * participant form plus the participant-less fallback
     * key, and the decision declines when any mark stood.
     * Shared by the async ack bound and the synchronous
     * ack branch (fix1573) — the sync branch used to ack
     * straight past a standing mark.
     */
    consumeReceiptHandoffFailure(node) {
        const stanzaId = typeof node.attrs?.id === 'string' && node.attrs.id.length > 0 ? node.attrs.id : undefined;
        if (stanzaId === undefined) {
            return false;
        }
        const stanzaChat = typeof node.attrs?.from === 'string' && node.attrs.from.length > 0 ? node.attrs.from : undefined;
        const stanzaParticipant = typeof node.attrs?.participant === 'string' && node.attrs.participant.length > 0 ? node.attrs.participant : undefined;
        const stanzaParticipantAlt = typeof node.attrs?.participant_alt === 'string' && node.attrs.participant_alt.length > 0 ? node.attrs.participant_alt : undefined;
        let handoffFailed = false;
        for (const key of this.receiptHandoffKeys(stanzaChat, stanzaParticipant, stanzaParticipantAlt, stanzaId)) {
            if (this.receiptHandoffFailed.delete(key)) {
                handoffFailed = true;
            }
        }
        if (this.receiptHandoffFailed.delete(this.receiptHandoffKey(stanzaChat, undefined, stanzaId))) {
            handoffFailed = true;
        }
        return handoffFailed;
    }
    sendNode(node) {
        // HB-561 addendum 2: a receipt stanza's handoff
        // outcome is recorded by its (chat, participant, id)
        // key (see noteReceiptHandoff) — the ack decision
        // for that message consults the record.
        const receiptKey = this.receiptHandoffKeysOf(node);
        if (!this.isOpen || !this.cipher || !this.transport) {
            this.noteReceiptHandoff(receiptKey, false);
            throw new errors_js_1.SessionError('not-open', `cannot send a stanza while the session is ${this.machine.state}`);
        }
        if (this.sendPoisoned) {
            this.noteReceiptHandoff(receiptKey, false);
            throw new errors_js_1.SessionError('session-poisoned', 'the send stream desynchronized after a failed send; the session is being re-established');
        }
        const transport = this.transport;
        let bytes;
        try {
            bytes = (0, index_js_1.encodeNode)(node);
        }
        catch (err) {
            this.noteReceiptHandoff(receiptKey, false);
            throw err;
        }
        let sendResult;
        try {
            sendResult = transport.send((0, noise_js_1.frameMessage)(this.cipher.encrypt(bytes)));
        }
        catch (err) {
            this.noteReceiptHandoff(receiptKey, false);
            // HB-891: the frame was encrypted — its nonce is spent —
            // but the handoff threw, so the peer never receives it
            // and its receive counter rejects every later frame on
            // this cipher. Poison the session so the close path
            // re-handshakes instead of letting later sends appear
            // to succeed into a dead stream.
            // HB-895 add. 4: a host transport's raw throw leaves
            // here as a structured SessionError, like the handshake
            // send path (add. 2) — never the raw host error.
            // HB-891 addendum 6: the verdict is built first and
            // handed to the poison, so a query riding this send
            // settles send-failed before the poison's synchronous
            // close can answer it transport-closed.
            const failure = isKernelError(err) ? err : new errors_js_1.SessionError('send-failed', safeErrorMessage(err));
            this.poisonAfterFailedSend(transport, failure);
            throw failure;
        }
        // HB-891 addendum 9: Transport.send is typed void,
        // but an async host send is type-legal (a
        // Promise<void> satisfies a void return) — its
        // result used to be discarded here, so a write
        // failing asynchronously spent the nonce, reported
        // success, orphaned its rejection, and desynced
        // the stream with no poison. A returned thenable
        // is adopted: fulfilment notes the handoff,
        // rejection notes the failure and poisons exactly
        // like the synchronous throw above. The plain
        // undefined return keeps the synchronous note.
        // HB-676 addendum 168 (fix1846): a false/null ack is
        // the transport's definitive "not written" verdict —
        // it used to note a successful handoff over a spent
        // nonce with no poison. It takes the throw path,
        // synchronously or on async settlement; a void or
        // object ack stays lawful. Addendum 214 (fix2003):
        // every other primitive or array ack is the same
        // refusal, not a written frame.
        if (isRefusedSyncAck(sendResult)) {
            this.noteReceiptHandoff(receiptKey, false);
            const failure = new errors_js_1.SessionError('send-failed', 'the transport refused the send');
            this.poisonAfterFailedSend(transport, failure);
            throw failure;
        }
        if (sendResult !== undefined) {
            void (0, thenable_js_1.adoptThenable)(sendResult).then((ack) => {
                if (!isVoidOrObjectAck(ack)) {
                    this.noteReceiptHandoff(receiptKey, false);
                    this.poisonAfterFailedSend(transport, new errors_js_1.SessionError('send-failed', 'the transport refused the send'));
                    return;
                }
                this.noteReceiptHandoff(receiptKey, true);
            }, (err) => {
                this.noteReceiptHandoff(receiptKey, false);
                const failure = isKernelError(err) ? err : new errors_js_1.SessionError('send-failed', safeErrorMessage(err));
                this.poisonAfterFailedSend(transport, failure);
            });
            return;
        }
        this.noteReceiptHandoff(receiptKey, true);
    }
    async sendNodeTracked(node) {
        // HB-561 addendum 5 (fix1573): the tracked path
        // records receipt handoffs exactly like sendNode —
        // it used to record nothing, so a receipt that
        // failed on the tracked path left no mark and the
        // ack sealed the loss. The outcome is noted at
        // settlement below: only a confirmed handoff
        // clears a standing failure mark, so an external
        // settlement (close/end) or a send timeout — whose
        // frame may still deliver but is unconfirmed —
        // notes the failure and the redelivery retries the
        // receipt.
        const receiptKey = this.receiptHandoffKeysOf(node);
        if (!this.isOpen || !this.cipher || !this.transport) {
            this.noteReceiptHandoff(receiptKey, false);
            throw new errors_js_1.SessionError('not-open', `cannot send a stanza while the session is ${this.machine.state}`);
        }
        if (this.sendPoisoned) {
            this.noteReceiptHandoff(receiptKey, false);
            throw new errors_js_1.SessionError('session-poisoned', 'the send stream desynchronized after a failed send; the session is being re-established');
        }
        // HB-891 addendum 8: the tracked-send queue is
        // capped before registration. A slow-but-settling
        // write never trips the poison path, so without a
        // depth verdict every call added a chain link and a
        // pendingSends entry — memory and tail latency grew
        // linearly with the caller's send rate. Past the
        // ceiling the send refuses queue-full at once,
        // before any chain state exists for it.
        if (this.pendingSends.size >= MAX_TRACKED_SEND_QUEUE) {
            this.noteReceiptHandoff(receiptKey, false);
            throw new errors_js_1.SessionError('send-queue-full', 'the tracked-send queue is full; the transport write is not keeping up');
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
        const pendingEntry = {
            handedOff: false,
            reject: (error) => {
                if (settle()) {
                    this.noteReceiptHandoff(receiptKey, false);
                    rejectSend(error);
                }
            }
        };
        const settle = () => {
            if (settled) {
                return false;
            }
            settled = true;
            this.pendingSends.delete(pendingEntry);
            signalSettled();
            return true;
        };
        this.pendingSends.add(pendingEntry);
        const controls = {
            isSettled: () => settled,
            settledSignal,
            markHandedOff: () => {
                pendingEntry.handedOff = true;
            },
            resolve: () => {
                if (settle()) {
                    this.noteReceiptHandoff(receiptKey, true);
                    resolveSend();
                }
            },
            reject: (error) => {
                if (settle()) {
                    this.noteReceiptHandoff(receiptKey, false);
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
            controls.reject(isKernelError(err) ? err : new errors_js_1.SessionError('send-failed', safeErrorMessage(err)));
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
            controls.reject(isKernelError(err) ? err : new errors_js_1.SessionError('send-failed', safeErrorMessage(err)));
            if (encrypted) {
                this.poisonAfterFailedSend(transport);
            }
            return;
        }
        // HB-891 addendum 5: read the sendTracked slot ONCE,
        // inside a guard, and use that one reading for both
        // the verdict and the call. The verdict read used to
        // sit outside every try, after encryption had spent
        // the Noise nonce: a throwing getter escaped raw to
        // sendNodeTracked's catch, which settled the send
        // WITHOUT poisoning — the frame never reached the
        // peer, the send counter ran one ahead, and every
        // later frame failed AEAD at the peer while this
        // client reported success. An unreadable slot is a
        // broken write verdict: settle and poison exactly
        // like a failed write.
        let sendTracked;
        try {
            sendTracked = transport.sendTracked;
        }
        catch (err) {
            controls.reject(isKernelError(err) ? err : new errors_js_1.SessionError('send-failed', safeErrorMessage(err)));
            this.poisonAfterFailedSend(transport);
            return;
        }
        if (typeof sendTracked !== 'function') {
            // Documented degradation: a transport without a tracked send
            // can only hand the frame to the socket synchronously, so
            // the promise resolves at handoff — exactly sendNode's
            // semantics — instead of pretending a confirmation exists.
            controls.markHandedOff();
            let sendResult;
            try {
                sendResult = transport.send(bytes);
            }
            catch (err) {
                // Settle with the real failure BEFORE poisoning:
                // the poison closes the transport, and a transport
                // whose close event lands synchronously would
                // otherwise settle this send as 'transport-closed'
                // and mask the actual send failure (HB-891).
                controls.reject(isKernelError(err) ? err : new errors_js_1.SessionError('send-failed', safeErrorMessage(err)));
                this.poisonAfterFailedSend(transport);
                return;
            }
            // HB-891 addendum 9: an async host send (a
            // Promise<void> is type-legal against the void
            // signature) used to resolve this tracked send
            // at handoff while its write was still in
            // flight — the rejection orphaned, the nonce
            // spent, no poison. The returned thenable is
            // the write verdict now: fulfilment resolves,
            // rejection settles with the real failure
            // before poisoning, and the same send deadline
            // as the tracked path bounds a write that
            // never settles. A plain undefined return
            // keeps the synchronous resolve.
            // HB-676 addendum 168 (fix1846): a synchronous
            // false/null ack refused the write — settle and
            // poison like a throw, never resolve at handoff.
            // Addendum 214 (fix2003): a primitive or array
            // ack is the same refusal on this arm too.
            if (isRefusedSyncAck(sendResult)) {
                controls.reject(new errors_js_1.SessionError('send-failed', 'the transport refused the send'));
                this.poisonAfterFailedSend(transport);
                return;
            }
            if (sendResult !== undefined) {
                let timeoutTimer;
                const timeoutSignal = new Promise((resolve) => {
                    timeoutTimer = setTimeout(() => resolve('timeout'), this.sendTimeoutMs);
                });
                const verdict = await Promise.race([
                    (0, thenable_js_1.adoptThenable)(sendResult).then(
                    // HB-676 addendum 168 (fix1846): an async
                    // false/null ack is a refused write, not
                    // a written frame. Addendum 214
                    // (fix2003): primitive and array acks
                    // refuse the same way.
                    (ack) => !isVoidOrObjectAck(ack)
                        ? { failed: new errors_js_1.SessionError('send-failed', 'the transport refused the send') }
                        : 'written', (err) => ({ failed: err })),
                    timeoutSignal,
                    controls.settledSignal.then(() => 'settled')
                ]);
                if (timeoutTimer !== undefined) {
                    clearTimeout(timeoutTimer);
                }
                if (verdict === 'written') {
                    controls.resolve();
                    return;
                }
                if (verdict === 'settled') {
                    return;
                }
                if (verdict === 'timeout') {
                    controls.reject(new errors_js_1.SessionError('send-timeout', `the tracked send did not settle within ${this.sendTimeoutMs}ms`, {
                        timeoutMs: this.sendTimeoutMs,
                        mayStillDeliver: true
                    }));
                    this.poisonAfterFailedSend(transport);
                    return;
                }
                controls.reject(isKernelError(verdict.failed) ? verdict.failed : new errors_js_1.SessionError('send-failed', safeErrorMessage(verdict.failed)));
                this.poisonAfterFailedSend(transport);
                return;
            }
            controls.resolve();
            return;
        }
        let tracked;
        controls.markHandedOff();
        try {
            tracked = sendTracked.call(transport, bytes);
        }
        catch (err) {
            // A transport that throws synchronously instead of
            // rejecting still settles the send here (HB-526) —
            // with the real failure, before the poison's close
            // can settle it as 'transport-closed' (HB-891).
            controls.reject(isKernelError(err) ? err : new errors_js_1.SessionError('send-failed', safeErrorMessage(err)));
            this.poisonAfterFailedSend(transport);
            return;
        }
        // fix2585 (HB-891 addendum 10): a lawful ack inside a
        // Promise carrying a definitive field read as a written
        // frame with no poison — the pinned then() below judges
        // only the settled ack. The container takes the
        // error-only ack's verdict first: settle it so its
        // rejection cannot orphan, then fail and poison.
        if (hasDefinitiveAnswerFields(tracked)) {
            (0, thenable_js_1.settleThenable)(tracked);
            controls.reject(new errors_js_1.SessionError('send-failed', 'the transport refused the tracked send'));
            this.poisonAfterFailedSend(transport);
            return;
        }
        // HB-891 addendum 3: pin the write verdict's `then` once
        // and verify it is stable. The gate used to read
        // tracked.then for the typeof check and the race below
        // read it again to call it: a getter flipping
        // function -> non-function between the reads threw a raw
        // TypeError out of this dispatch, past every poison path,
        // so the spent nonce desynchronized the stream while the
        // next send reported success. A `then` that is missing,
        // throws on read, or changes between reads is a broken
        // write verdict — the frame is encrypted and its nonce
        // spent, so it settles and poisons exactly like a failed
        // write.
        let trackedThen;
        try {
            trackedThen = tracked ? tracked.then : undefined;
            const verifiedThen = tracked ? tracked.then : undefined;
            if (verifiedThen !== trackedThen) {
                trackedThen = undefined;
            }
        }
        catch {
            trackedThen = undefined;
        }
        if (typeof trackedThen !== 'function') {
            // A transport that answers with a non-promise (or a
            // broken thenable) has not confirmed anything: settle
            // the send with a structured error instead of crashing
            // on the missing .then and leaking the pending-send
            // entry (HB-526).
            controls.reject(new errors_js_1.SessionError('send-failed', 'the tracked send did not return a promise'));
            this.poisonAfterFailedSend(transport);
            return;
        }
        const writeThen = trackedThen;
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
        // HB-891: settle with the write failure inside the
        // rejection callback itself — a transport that fires its
        // close event synchronously on write failure would
        // otherwise settle this send as 'transport-closed' from
        // onTransportClosed before the race continuation runs,
        // masking the real failure.
        const settleWriteFailure = (err) => {
            trackedFailed = true;
            trackedError = err;
            if (!controls.isSettled()) {
                controls.reject(isKernelError(err) ? err : new errors_js_1.SessionError('send-failed', safeErrorMessage(err)));
            }
        };
        // HB-891 addendum 3: the write verdict is the pinned
        // then() call AND whatever that call returns. A foreign
        // thenable whose then() fulfils through its callback but
        // hands back a rejected promise used to reject the race
        // raw (the race adopted the return), throwing out of
        // this dispatch without poisoning the spent nonce. The
        // verdict therefore completes only when the callback
        // has fired and the then() return has settled clean; a
        // rejected return, or a then() that throws, is a failed
        // write like any other. A verdict that never completes
        // still meets the deadline below and poisons as a
        // timeout.
        const writeSignal = new Promise((resolveWrite) => {
            let callbackSettled = false;
            let returnSettled = false;
            const maybeResolve = () => {
                if (callbackSettled && returnSettled) {
                    resolveWrite();
                }
            };
            let returned;
            try {
                returned = writeThen.call(tracked, (ack) => {
                    // HB-676 addendum 168 (fix1846): a tracked
                    // write resolving false/null refused the
                    // frame — settle as a failed write (and
                    // poison below), never as written.
                    // Addendum 214 (fix2003): a primitive
                    // or array ack refuses it too.
                    if (!isVoidOrObjectAck(ack)) {
                        settleWriteFailure(new errors_js_1.SessionError('send-failed', 'the transport refused the tracked send'));
                    }
                    callbackSettled = true;
                    maybeResolve();
                }, (err) => {
                    callbackSettled = true;
                    settleWriteFailure(err);
                    maybeResolve();
                });
            }
            catch (err) {
                settleWriteFailure(err);
                resolveWrite();
                return;
            }
            void (0, thenable_js_1.adoptThenable)(returned).then(() => {
                returnSettled = true;
                maybeResolve();
            }, (err) => {
                returnSettled = true;
                settleWriteFailure(err);
                resolveWrite();
            });
        });
        try {
            await Promise.race([
                writeSignal,
                controls.settledSignal,
                timeoutSignal
            ]);
        }
        catch (err) {
            // HB-891 addendum 3: every post-encryption throw in
            // this dispatch settles and poisons — a throw that
            // escaped to sendNodeTracked's catch settled the send
            // without poisoning, and the next frame went out
            // under the following nonce to fail AEAD at the peer
            // while this client reported success.
            if (!controls.isSettled()) {
                controls.reject(isKernelError(err) ? err : new errors_js_1.SessionError('send-failed', safeErrorMessage(err)));
            }
            this.poisonAfterFailedSend(transport);
            return;
        }
        finally {
            if (timeoutTimer !== undefined) {
                clearTimeout(timeoutTimer);
            }
        }
        // HB-891 addendum 3: the write-failure verdict is judged
        // before the settled early-return. The rejection callback
        // settles the send itself (so a synchronous close event
        // cannot mask the real failure as 'transport-closed'),
        // which means controls.isSettled() is already true here
        // for every failed write — returning on it first skipped
        // the poison entirely and left the spent nonce to
        // desynchronize the stream.
        if (trackedFailed) {
            controls.reject(isKernelError(trackedError) ? trackedError : new errors_js_1.SessionError('send-failed', safeErrorMessage(trackedError)));
            this.poisonAfterFailedSend(transport);
            return;
        }
        if (controls.isSettled()) {
            // Settled from outside while the write was in flight:
            // the caller already has its answer.
            return;
        }
        if (timedOut) {
            // HB-676 addendum 144: the frame was already
            // handed to sendTracked, so the timeout verdict
            // carries mayStillDeliver like every other
            // timeout verdict in the tree (addendum 117) —
            // without the mark a host retrying after
            // reconnect could deliver the same message
            // twice with no warning.
            controls.reject(new errors_js_1.SessionError('send-timeout', `the tracked send did not settle within ${this.sendTimeoutMs}ms`, {
                timeoutMs: this.sendTimeoutMs,
                mayStillDeliver: true
            }));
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
        // HB-676 addendum 75: the thenable probe itself can throw
        // (a `then` getter), and a thenable whose then() returns a
        // rejected promise looks settled to native assimilation
        // while orphaning that rejection. Worse, a thenable that
        // resolves without ever delivering the close event left
        // the session a zombie — close never announced, recovery
        // never ran. Adopt the result (observing whatever then()
        // returns) and drive the close path synthetically on
        // either settlement; the identity guard in
        // onTransportClosed makes a real close event arriving
        // first (or afterwards) a ghost, so recovery still runs
        // exactly once.
        let thenable;
        try {
            thenable =
                result !== null &&
                    (typeof result === 'object' || typeof result === 'function') &&
                    typeof result.then === 'function';
        }
        catch {
            this.onTransportClosed(transport, { unexpected: true });
            return;
        }
        if (!thenable) {
            this.onTransportClosed(transport, { unexpected: true });
            return;
        }
        // HB-895 addendum 9: the settlement wait itself is
        // bounded — a close() that never settles and never emits
        // the close event left onTransportClosed unrun forever
        // (no close event, no reconnect, a zombie session). Race
        // the adopted close against the bound and drive the close
        // path on whichever lands first; the timer is owned here
        // and cleared on settlement, and the identity guard in
        // onTransportClosed keeps a late real close a ghost.
        let driven = false;
        let closeTimer;
        const driveClose = () => {
            if (driven) {
                return;
            }
            driven = true;
            if (closeTimer !== undefined) {
                clearTimeout(closeTimer);
            }
            this.onTransportClosed(transport, { unexpected: true });
        };
        closeTimer = setTimeout(driveClose, TRANSPORT_CLOSE_BOUND_MS);
        // HB-496 addendum 1: no unref — this timer holds the
        // close path's completion; a plain host process whose
        // only pending work is this close must not exit
        // before the bound drives it.
        void (0, thenable_js_1.adoptThenable)(result).then(driveClose, driveClose);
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
    poisonAfterFailedSend(transport, failure) {
        if (this.transport !== transport) {
            return;
        }
        // HB-891 addendum 6: settle the query whose send is on
        // the stack with its real send failure BEFORE the
        // failure close below — a transport whose close event
        // lands synchronously would otherwise reject every
        // pending query transport-closed and mask the
        // send-failed verdict this query is owed (the tracked
        // path settles before poisoning the same way).
        // HB-891 addendum 7: the failure belongs to the
        // TOP of the sending stack — the send that just
        // threw — while an outer send still on the stack
        // keeps its marker for its own verdict.
        const sendingId = this.sendingQueryIds[this.sendingQueryIds.length - 1];
        if (failure !== undefined && sendingId !== undefined) {
            const entry = this.pending.get(sendingId);
            if (entry) {
                this.dropPending(sendingId);
                entry.reject(failure);
            }
        }
        this.sendPoisoned = true;
        // HB-891: tracked sends still queued behind the failed
        // write are refused as poisoned — their nonces were
        // never spent. Settling them here, before the failure
        // close, keeps the close path from answering them
        // 'transport-closed' and masking the poison verdict
        // the queued dispatch would have given.
        this.rejectAllPendingSends(new errors_js_1.SessionError('session-poisoned', 'the send stream desynchronized after a failed send; the session is being re-established'));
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
        // HB-1004 addendum 79: snapshot the attribute bag exactly
        // once. Re-reading node.attrs for the guard, the id, the
        // outgoing spread and the response binding let a changing
        // getter send one stanza and bind its response to another
        // destination entirely.
        // HB-1004 addendum 193 (query facet): every read of the
        // caller's node here — attrs, tag, the prototype probe,
        // the attribute spread — can throw raw through a hostile
        // accessor or Proxy trap. query() owes its caller a
        // rejected promise, never a synchronous raw throw, so an
        // unreadable node refuses as session/bad-query-node.
        let rawAttrs;
        let nodeTag;
        try {
            rawAttrs = node.attrs;
            nodeTag = node.tag;
        }
        catch {
            return Promise.reject(new errors_js_1.SessionError('bad-query-node', 'the query node could not be read (an accessor threw)'));
        }
        if (rawAttrs !== undefined && rawAttrs !== null) {
            let proto;
            try {
                proto = typeof rawAttrs === 'object' ? Object.getPrototypeOf(rawAttrs) : undefined;
            }
            catch {
                return Promise.reject(new errors_js_1.SessionError('bad-query-node', 'the query node attributes could not be read (an accessor threw)'));
            }
            if (proto !== Object.prototype && proto !== null) {
                return Promise.reject(new errors_js_1.CodecError('invalid-attrs', `node "${(0, errors_js_1.safeStringify)(nodeTag)}" attributes must be a plain string record`, {
                    received: isArrayValue(rawAttrs) ? 'array' : typeof rawAttrs
                }));
            }
        }
        let attrsSnapshot;
        try {
            attrsSnapshot = { ...(rawAttrs ?? {}) };
        }
        catch {
            return Promise.reject(new errors_js_1.SessionError('bad-query-node', 'the query node attributes could not be read (an accessor threw)'));
        }
        // HB-547 addendum 6: floor at 1 ms like every sibling
        // sanitizer — a fractional 0.4 ms rounded to a 0 ms
        // timer and the query failed before any answer could
        // arrive.
        const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(MAX_QUERY_TIMEOUT_MS, Math.max(1, Math.round(timeoutMs))) : DEFAULT_QUERY_TIMEOUT_MS;
        // An empty-string id can never be matched on the way back in
        // (routeNode only routes non-empty ids), so it counts as no id
        // at all and a generated one takes its place — registering the
        // empty id would strand the query until its timeout. A
        // whitespace-only id is the same non-identity (HB-1018
        // add. 12): no real response echoes it as an id, so it also
        // counts as no id rather than being sent and stranded.
        const suppliedId = attrsSnapshot['id'];
        // fix2051 (HB-982 addendum 229): an overlong supplied id
        // refuses structured (the echo is capped) instead of
        // parking a megabyte-long pending key.
        if (typeof suppliedId === 'string' && suppliedId.length > MAX_SUPPLIED_QUERY_ID_LENGTH) {
            return Promise.reject(new errors_js_1.SessionError('bad-query-node', `query id "${(0, safe_render_js_1.sliceWellFormed)(suppliedId, 512)}" exceeds the length cap`, {
                id: (0, safe_render_js_1.sliceWellFormed)(suppliedId, 512),
                idLength: suppliedId.length
            }));
        }
        // Generated ids are unguessable (HB-650): a sequential id
        // would let any stanza injector forge a response for a query
        // it never saw. The duplicate gate below still applies to the
        // generated value, and routeNode binds the response to the
        // registered to/xmlns/type on top of the id.
        // HB-1018 addendum 78: a supplied id carrying a lone
        // surrogate is not well-formed text — the encoder
        // writes it as U+FFFD, the response carries the
        // U+FFFD spelling, and the exact-match pending table
        // never meets it, stranding the query until timeout.
        // Like the empty id, it counts as no id and a
        // generated one takes its place on the wire.
        const id = typeof suppliedId === 'string' && suppliedId.trim().length > 0 && !(0, safe_render_js_1.hasLoneSurrogate)(suppliedId)
            ? suppliedId
            : `v3q-${(0, node_crypto_1.randomBytes)(9).toString('hex')}`;
        if (this.pendingIds.has(id)) {
            // fix2051 (HB-982 addendum 229): error echoes are capped.
            return Promise.reject(new errors_js_1.SessionError('duplicate-query-id', `a query with id "${(0, safe_render_js_1.sliceWellFormed)(id, 512)}" is already pending`, {
                id: (0, safe_render_js_1.sliceWellFormed)(id, 512)
            }));
        }
        // HB-1035 addendum 14: the id rides first in the
        // attribute order (id, to, type, xmlns) — the order the
        // recorded healthy flow emits. The encoder writes
        // attributes in object order, so the spread alone put
        // the id last on every query this client sent.
        const restAttrs = { ...attrsSnapshot };
        delete restAttrs['id'];
        // HB-1004 addendum 193 (query facet): the node spread
        // reads every own enumerable getter on the caller's
        // node — a throwing one refuses as bad-query-node
        // instead of escaping query() synchronously.
        let outgoing;
        try {
            outgoing = { ...node, attrs: { id, ...restAttrs } };
        }
        catch {
            return Promise.reject(new errors_js_1.SessionError('bad-query-node', 'the query node could not be read (an accessor threw)'));
        }
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.dropPending(id);
                reject(new errors_js_1.SessionError('query-timeout', `query "${(0, safe_render_js_1.sliceWellFormed)(id, 512)}" received no response within ${timeout}ms`, {
                    id: (0, safe_render_js_1.sliceWellFormed)(id, 512),
                    timeoutMs: timeout
                }));
            }, timeout);
            // HB-1018 add. 12: a whitespace-only to/xmlns/type binds
            // against a value no real response carries, stranding the
            // query until timeout (or, for type, silently weakening
            // the binding). Like the empty string, it counts as
            // absent in the binding; the outgoing stanza itself is
            // the caller's and goes out unchanged.
            const to = outgoing.attrs?.to;
            const xmlns = outgoing.attrs?.xmlns;
            const queryType = outgoing.attrs?.type;
            // HB-1018 addendum 78: same stranding shape in the
            // binding — a lone-surrogate to/xmlns/type rides
            // the wire as U+FFFD, so no decoded response can
            // ever equal it. Like the whitespace-only value
            // above, it counts as absent in the binding.
            this.pending.set(id, {
                resolve,
                reject,
                timer,
                ...(typeof to === 'string' && to.trim().length > 0 && !(0, safe_render_js_1.hasLoneSurrogate)(to) ? { to } : {}),
                ...(typeof xmlns === 'string' && xmlns.trim().length > 0 && !(0, safe_render_js_1.hasLoneSurrogate)(xmlns) ? { xmlns } : {}),
                ...(typeof queryType === 'string' && queryType.trim().length > 0 && !(0, safe_render_js_1.hasLoneSurrogate)(queryType) ? { queryType } : {})
            });
            this.pendingIds.add(id);
            this.sendingQueryIds.push(id);
            try {
                this.sendNode(outgoing);
            }
            catch (err) {
                this.dropPending(id);
                clearTimeout(timer);
                reject(isKernelError(err) ? err : new errors_js_1.SessionError('send-failed', safeErrorMessage(err)));
            }
            finally {
                // HB-891 addendum 7: remove THIS send's
                // marker only — an outer send's marker
                // underneath survives a re-entrant
                // inner send.
                const markerIndex = this.sendingQueryIds.lastIndexOf(id);
                if (markerIndex >= 0) {
                    this.sendingQueryIds.splice(markerIndex, 1);
                }
            }
        });
    }
    onNode(tag, handler, options) {
        // HB-989 add. 1: registration after end/dispose, or with a
        // non-string tag / non-function handler, is a dead
        // registration accepted silently — refuse it structured,
        // mirroring the bus and transport boundaries.
        if (this.ended) {
            throw new errors_js_1.SessionError('client-closed', 'cannot subscribe on a closed client', { reason: 'disposed' });
        }
        // HB-1018 addendum 7: a whitespace tag names no stanza either.
        // HB-1004 addendum 267: the handler verdict probes
        // liveness like the bus (addendum 215) — a revoked
        // callable Proxy registered as a handler that threw
        // on every matching stanza forever.
        // fix2444 (HB-975 addendum 122): a handler carrying a
        // definitive failure field is a handler stated failed.
        if (typeof tag !== 'string' || tag.length > MAX_NODE_HANDLER_TAG_LENGTH || tag.trim().length === 0 || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(tag) || !isLiveFunction(handler) || hasDefinitiveFields(handler)) {
            throw new errors_js_1.SessionError('bad-node-handler', 'onNode requires a non-empty string tag and a handler function');
        }
        // HB-1035 addendum 37: a declared settle bound is read
        // once, defensively — a throwing accessor or a bound
        // outside the timer domain is the same structured
        // refusal as a bad handler, never a raw throw or a
        // silently shortened ack wait.
        // HB-729 addendum 39: the options value itself takes a
        // record + closed-key verdict first — a typo'd
        // `settleBoundMS` used to drop in silence (the ack
        // bound the host meant to declare never armed), and a
        // non-record options (a string) registered cleanly
        // because its settleBoundMs read answered undefined.
        let settleBoundMs;
        if (options !== undefined) {
            if (options === null || typeof options !== 'object' || isArrayValue(options)) {
                throw new errors_js_1.SessionError('bad-node-handler', 'onNode options must be an options object when supplied');
            }
            let optionKeys;
            try {
                optionKeys = Object.keys(options);
            }
            catch {
                throw new errors_js_1.SessionError('bad-node-handler', 'onNode options could not be read (an accessor threw)');
            }
            if (optionKeys.length > 64) {
                throw new errors_js_1.SessionError('bad-node-handler', 'onNode options carry too many keys');
            }
            for (const key of optionKeys) {
                if (key !== 'settleBoundMs') {
                    throw new errors_js_1.SessionError('bad-node-handler', `onNode options received an unrecognised key: ${(0, safe_render_js_1.sliceWellFormed)(key, 512)}`, { key: (0, safe_render_js_1.sliceWellFormed)(key, 512) });
                }
            }
            let declared;
            try {
                declared = options.settleBoundMs;
            }
            catch {
                throw new errors_js_1.SessionError('bad-node-handler', 'onNode options could not be read (an accessor threw)');
            }
            if (declared !== undefined) {
                if (typeof declared !== 'number' || !Number.isFinite(declared) || declared <= 0) {
                    throw new errors_js_1.SessionError('bad-node-handler', 'onNode settleBoundMs must be a finite positive number when supplied', {
                        settleBoundMsType: typeof declared
                    });
                }
                settleBoundMs = Math.min(Math.round(declared), MAX_TIMER_MS);
            }
        }
        // HB-795 addendum 64: the registry is capped — a new
        // tag past the tag ceiling, or a new registration
        // past the per-tag ceiling, refuses structured
        // instead of growing the map without bound for the
        // client's life. A repeat subscription of a
        // registered handler is a refcount increment, not a
        // new registration, and stays legal at the caps.
        let set = this.nodeHandlers.get(tag);
        if (!set) {
            if (this.nodeHandlers.size >= MAX_NODE_HANDLER_TAGS) {
                throw new errors_js_1.SessionError('node-handler-limit', 'onNode tag registry is at its cap');
            }
            set = new Set();
            this.nodeHandlers.set(tag, set);
        }
        // HB-795 addendum 49: a repeat subscription of the same
        // handler returns a handle on the existing registration
        // and holds one more reference; the registration leaves
        // only when its last handle unsubscribes, and a spent
        // handle can never delete a newer registration.
        let registration;
        for (const existing of set) {
            if (existing.handler === handler) {
                registration = existing;
                break;
            }
        }
        if (!registration) {
            if (set.size >= MAX_NODE_HANDLERS_PER_TAG) {
                throw new errors_js_1.SessionError('node-handler-limit', 'onNode handler registry for this tag is at its cap');
            }
            registration = { handler, refs: 0 };
            set.add(registration);
        }
        // HB-1035 addendum 37: a repeat registration of the
        // same handler keeps the LARGEST declared bound — one
        // owner's shorter (or absent) declaration must never
        // shorten the ack wait another owner declared for
        // the shared registration.
        if (settleBoundMs !== undefined) {
            registration.settleBoundMs = Math.max(registration.settleBoundMs ?? 0, settleBoundMs);
        }
        registration.refs += 1;
        let active = true;
        return () => {
            if (!active) {
                return;
            }
            active = false;
            registration.refs -= 1;
            if (registration.refs > 0) {
                return;
            }
            set.delete(registration);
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
        // fix1778 (HB-496 addendum 4): a scheduled listener that
        // re-entered prewarm() already replaced this job before its
        // timer existed — arming it now would orphan a ref'd timer
        // no cancel path owns. Only the still-active job arms.
        if (this.prewarmJob !== job || job.phase !== 'scheduled') {
            return promise;
        }
        job.timer = setTimeout(() => {
            this.startPrewarmJob(job);
        }, this.prewarmDelayMs);
        // HB-496 addendum 1: no unref — the job timer holds
        // the prewarm() promise's settlement; unref'd, a
        // plain host script awaiting prewarm() exited
        // silently with the promise never settled.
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
                code: isKernelError(err) ? err.code : 'unknown'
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
        if (this.ended && this.pendingTeardownTransport === undefined) {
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
    /** HB-1035 addendum 12: clear every armed ack settle-bound timer (end() and transport close own this). */
    clearAckBoundTimers() {
        for (const timer of this.ackBoundTimers) {
            clearTimeout(timer);
        }
        this.ackBoundTimers.clear();
        // Addendum 13: the overflow queue and its shared
        // timer belong to the same connection — a dead
        // session's deadlines must not ack into the next one.
        if (this.ackOverflowTimer !== undefined) {
            clearTimeout(this.ackOverflowTimer);
            this.ackOverflowTimer = undefined;
        }
        this.ackOverflowEntries.clear();
    }
    /**
     * HB-1035 addendum 13: (re)arm the single overflow timer
     * for the earliest outstanding overflow deadline; the
     * timer fires every entry due by then and re-arms for
     * the next. An entry whose handlers settle first removes
     * itself, which can leave the timer aimed at a deadline
     * no entry still holds — the firing then finds nothing
     * due and simply re-arms.
     * Addendum 41: the earliest deadline is scanned, not
     * assumed to be the first-inserted entry. Per-stanza
     * settle bounds (addendum 37) broke the old
     * insertion-order-equals-deadline-order assumption: a
     * short-bound stanza entering overflow behind a
     * long-bound one was acked at the long deadline, past
     * its own bound, exactly during the floods the overflow
     * path exists for.
     */
    armAckOverflowTimer() {
        // HB-1035 addendum 19: an ended client arms no ack
        // timer — the re-arm after a firing must not resurrect
        // one past teardown.
        if (this.ended) {
            return;
        }
        if (this.ackOverflowTimer !== undefined) {
            clearTimeout(this.ackOverflowTimer);
            this.ackOverflowTimer = undefined;
        }
        let earliest;
        for (const entry of this.ackOverflowEntries) {
            if (earliest === undefined || entry.deadline < earliest.deadline) {
                earliest = entry;
            }
        }
        if (earliest === undefined) {
            return;
        }
        const timer = setTimeout(() => {
            if (this.ackOverflowTimer === timer) {
                this.ackOverflowTimer = undefined;
            }
            // fix1334 (HB-1035 addendum 47): overflow
            // deadlines are monotonic — the wall-clock
            // deadline acked overflow stanzas early on
            // a forward jump (before their handlers
            // committed, so no redelivery) and past
            // their bound on a backward one. The main
            // timer path already rides setTimeout.
            const now = performance.now();
            for (const entry of [...this.ackOverflowEntries]) {
                if (entry.deadline <= now) {
                    this.ackOverflowEntries.delete(entry);
                    entry.ackOnce();
                }
            }
            this.armAckOverflowTimer();
        }, Math.max(0, earliest.deadline - performance.now()));
        timer.unref?.();
        this.ackOverflowTimer = timer;
    }
    async performEnd() {
        this.ended = true;
        this.sessionGeneration += 1;
        // HB-690 addendum 3: the session stops accepting sends
        // the moment teardown begins, not when it finishes.
        // isOpen used to stay true through the whole teardown
        // window (which widens with a slow creds store), so
        // sendNode/query issued after end() was called still
        // put frames on the wire — query frames whose answers
        // could never be processed, the reassembler already
        // disposed. Closing the gate here makes every send
        // surface refuse from the first teardown step; queued
        // tracked dispatches re-check isOpen at their turn.
        this.isOpen = false;
        this.clearAckBoundTimers();
        // HB-1035 addendum 14: release the pre-open ib queue and
        // the app-state patcher with the client — dispose leaves
        // zero timers, listeners and queued stanzas behind, and
        // the generation bump keeps a settling resync from
        // persisting past end().
        this.preOpenIbQueue = [];
        this.preOpenIbBytes = 0;
        this.announcedPresenceName = undefined;
        this.appStateResyncGeneration += 1;
        this.appStatePatcher?.dispose();
        this.appStatePatcher = undefined;
        this.snapshotMediaService?.dispose();
        this.snapshotMediaService = undefined;
        this.appStateKeyRequestHandlers.clear();
        this.appStateKeyRequested.clear();
        // HB-734: parked pre-handshake frames are released at end(),
        // not retained on a client the host may hold indefinitely.
        this.earlyFrames = [];
        this.earlyFramesBytes = 0;
        this.earlyFramesDropped = 0;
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
        // HB-676 addendum 137: the save drain below must run
        // even if the manager dispose fails — a rejection
        // here used to skip it, letting a late save land
        // after end() returned over a successor's creds.
        try {
            await this.pairingCodeManager.dispose();
        }
        catch {
            // The drain below owns what happens next.
        }
        // HB-705 addendum 2: join the pre-key pass chain —
        // a rotation or replenishment pass in flight at
        // end() used to outlive it, minting (and marking
        // unpublished) after teardown returned. The
        // passes are individually bounded, and the join
        // takes the same per-link bound as the creds
        // drain below, so a provider that never settles
        // cannot park teardown.
        {
            let boundTimer;
            const bound = new Promise((resolve) => {
                boundTimer = setTimeout(resolve, this.credsLoadTimeoutMs);
            });
            try {
                await Promise.race([this.preKeyPassChain, bound]);
            }
            finally {
                if (boundTimer !== undefined) {
                    clearTimeout(boundTimer);
                }
            }
        }
        // HB-944 / HB-948 add. 2: the manager dispose above joins
        // the manager's own saves, but THIS client's saves (the
        // finishPairing completion save, the doConnect recovery
        // persist, a repair save) are a separate chain — a save
        // still parked, or one that already lost its timeout race,
        // would land after end() returns and overwrite a successor
        // client's credentials in the shared store. Await the
        // underlying saves to quiescence before returning.
        // `ended` is already set, so a late settlement cannot
        // spawn a fresh repair save while this loop runs.
        // HB-944 addendum 2: the bound is per save, not one budget
        // for the whole set — since HB-732 addendum 2 serialized
        // the saves, N healthy saves each inside the store budget
        // need N sequential budgets to land, and a single total
        // bound expired before the last one landed. Each distinct
        // underlying save is awaited with its own budget in turn
        // (saves issued while the loop runs join the queue), so a
        // store that never answers is still bounded per link —
        // every link already carries its own chain bound
        // (HB-827 add. 1: end() returns while a save is still
        // held, and that save's own post-save guard keeps it
        // from emitting or promoting after close).
        if (this.credsSavesInFlight.size > 0) {
            const waited = new Set();
            for (;;) {
                const pending = [...this.credsSavesInFlight].filter((save) => !waited.has(save));
                if (pending.length === 0) {
                    break;
                }
                for (const save of pending) {
                    waited.add(save);
                    let boundTimer;
                    const bound = new Promise((resolve) => {
                        boundTimer = setTimeout(resolve, this.credsLoadTimeoutMs);
                        // HB-496 addendum 1: ref'd — this bound
                        // holds end()'s settlement.
                    });
                    try {
                        // The save keeps the race's handlers, so a
                        // settlement after its bound can never
                        // surface as an orphan rejection.
                        await Promise.race([
                            save.then(() => undefined, () => undefined),
                            bound
                        ]);
                    }
                    finally {
                        if (boundTimer !== undefined) {
                            clearTimeout(boundTimer);
                        }
                    }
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
                // HB-496 addendum 1: ref'd — this bound holds
                // end()'s settlement.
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
        // HB-1035 addendum 19: repeat the ack-timer clear after
        // the handlers leave — a stanza routed while this
        // teardown was parked on its awaits (a handler that
        // called end() itself) could arm a bound timer after
        // the first clear; teardown must still resolve with
        // zero ack timers registered.
        this.clearAckBoundTimers();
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
        const transport = this.transport ?? this.pendingTeardownTransport;
        this.pendingTeardownTransport = undefined;
        this.detachTransport();
        if (transport) {
            // HB-676 addendum 199 (fix1944): the close and
            // dispose acks are judged — a transport answering
            // a primitive or array ack refused to close, and
            // end() used to resolve over the live transport
            // while the machine transitioned closed. A
            // refused ack is retried once; a refusal that
            // stands surfaces structured BEFORE the closed
            // transition, with the transport retained so a
            // later end() retries the teardown. A throw or a
            // bound expiry keeps the old verdict: shutdown is
            // not blocked by a failing close (HB-797).
            const refused = await this.teardownTransportAcked(transport);
            if (refused.length > 0) {
                this.pendingTeardownTransport = transport;
                throw new errors_js_1.SessionError('transport-close-failed', 'the transport refused to close during shutdown', {
                    operations: refused.join(',')
                });
            }
        }
        if (this.machine.state !== 'closed' && this.machine.can('close')) {
            this.transition('close');
        }
        this.events.emit('connection', { state: 'closed' });
        this.events.emit('close', { unexpected: false });
    }
    /**
     * Judge one transport teardown (HB-676 addendum 199,
     * fix1944): close, then dispose, each ack judged
     * void-or-object with one retry on a refused ack. The
     * whole teardown shares the flush bound — an ack that
     * never lands is unknown, not refused, and a throw or
     * rejection keeps the HB-797 verdict (shutdown is not
     * blocked). Returns the operations whose refusal stood
     * after the retry.
     */
    async teardownTransportAcked(transport) {
        const deadline = Date.now() + this.flushTimeoutMs;
        const timeoutMark = {};
        const callAcked = async (call) => {
            let result;
            try {
                result = call();
            }
            catch {
                return 'unknown';
            }
            // fix2586 (HB-676 addendum 290): a lawful close ack
            // inside a Promise carrying a definitive field read
            // as closed in one call — adoption below judges only
            // the settled ack. The container takes the error-only
            // ack's refused verdict (one retry, then the refusal
            // stands); the dispose ack riding this same helper
            // takes the identical teardown judgement. Settled
            // first so its rejection cannot orphan.
            if (hasDefinitiveAnswerFields(result)) {
                (0, thenable_js_1.settleThenable)(result);
                return 'refused';
            }
            const remaining = deadline - Date.now();
            if (remaining <= 0) {
                (0, thenable_js_1.settleThenable)(result);
                return 'unknown';
            }
            let timer;
            const bound = new Promise((resolve) => {
                timer = setTimeout(() => resolve(timeoutMark), remaining);
                // HB-496 addendum 1: ref'd — this bound holds
                // end()'s settlement.
            });
            try {
                const ack = await Promise.race([(0, thenable_js_1.adoptThenable)(result), bound]);
                if (ack === timeoutMark) {
                    return 'unknown';
                }
                return isVoidOrObjectAck(ack) ? 'lawful' : 'refused';
            }
            catch {
                return 'unknown';
            }
            finally {
                if (timer !== undefined) {
                    clearTimeout(timer);
                }
            }
        };
        const refused = [];
        const closeVerdict = await callAcked(() => transport.close());
        if (closeVerdict === 'refused' && (await callAcked(() => transport.close())) === 'refused') {
            refused.push('close');
        }
        // HB-1004 addendum 228: the dispose verdict read
        // itself sits inside a guard — a throwing getter
        // counts as absent, and each attempt re-reads the
        // slot it calls.
        const callDispose = () => {
            let dispose;
            try {
                dispose = transport.dispose;
            }
            catch {
                return undefined;
            }
            if (typeof dispose !== 'function') {
                return undefined;
            }
            const disposeFn = dispose;
            return disposeFn.call(transport);
        };
        const disposeVerdict = await callAcked(callDispose);
        if (disposeVerdict === 'refused' && (await callAcked(callDispose)) === 'refused') {
            refused.push('dispose');
        }
        return refused;
    }
    /**
     * Fire-and-forget teardown for the synchronous cleanup
     * paths (HB-676 addendum 199, fix1944): a refused
     * close/dispose ack is retried once, synchronously when
     * the refusal is synchronous and on settlement when it
     * is async. Throws and rejections are swallowed exactly
     * as before — these paths own no caller to surface to,
     * and a refusal that stands leaves the ghost guards to
     * protect the live session.
     */
    retryRefusedTeardown(call) {
        let result;
        try {
            result = call();
        }
        catch {
            return;
        }
        if (isRefusedSyncAck(result)) {
            try {
                (0, thenable_js_1.settleThenable)(call());
            }
            catch {
                // The retry threw; cleanup continues.
            }
            return;
        }
        void (0, thenable_js_1.adoptThenable)(result).then((ack) => {
            if (isVoidOrObjectAck(ack)) {
                return;
            }
            try {
                (0, thenable_js_1.settleThenable)(call());
            }
            catch {
                // The retry threw; cleanup continues.
            }
        }, () => {
            // A rejected teardown ack is swallowed like a throw.
        });
    }
    async dispose() {
        try {
            await this.end();
        }
        finally {
            this.events.dispose();
        }
    }
    // ---- pairing port ------------------------------------------------------
    supplyChallenge(challenge) {
        // fix2212 (HB-982 addendum 258): a lawful challenge beside
        // a definitive refusal record (acknowledged:false or a
        // non-empty error) is a refused challenge, not a live
        // one — judge it before kind/value validation so it
        // neither charges the reissue budget nor emits.
        if (challenge && typeof challenge === 'object' && !isArrayValue(challenge) && !isVoidOrObjectAck(challenge)) {
            throw new errors_js_1.SessionError('bad-challenge', 'a pairing challenge carries a definitive refusal record');
        }
        // HB-1004 add. 5: snapshot the challenge before validation —
        // transition() emits synchronously, and a listener mutating
        // the caller's object used to change the emitted value after
        // it had been validated (pairingCode: '' in awaiting-scan).
        // HB-1004 addendum 134: a throwing challenge getter takes
        // the same structured refusal as a malformed challenge.
        let kind;
        let value;
        let expiresAt;
        try {
            kind = challenge && typeof challenge === 'object' && !isArrayValue(challenge) ? challenge.kind : undefined;
            value = challenge && typeof challenge === 'object' && !isArrayValue(challenge) ? challenge.value : undefined;
            expiresAt = challenge && typeof challenge === 'object' && !isArrayValue(challenge) ? challenge.expiresAt : undefined;
        }
        catch {
            throw new errors_js_1.SessionError('bad-challenge', 'a pairing challenge could not be read (an accessor threw)');
        }
        // HB-1018 addendum 7: a whitespace-only challenge value is no
        // challenge — it used to pass the length-only guard and only
        // fail on the state check (or emit a blank qr/code).
        if ((kind !== 'qr' && kind !== 'code') || typeof value !== 'string' || value.trim().length === 0 || /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value)) {
            throw new errors_js_1.SessionError('bad-challenge', 'a pairing challenge needs a kind (qr|code) and a non-empty value');
        }
        // HB-982 addendum 105: an unbounded value rode verbatim
        // into the qr/pairingCode event — a host bridge feeding
        // challenges from an untrusted source could flood every
        // QR consumer with a 100k-char payload. A real challenge
        // is a short token string; cap it at this boundary.
        if (value.length > MAX_CHALLENGE_VALUE_CHARS) {
            throw new errors_js_1.SessionError('bad-challenge', `a pairing challenge value must be at most ${MAX_CHALLENGE_VALUE_CHARS} characters`, {
                length: value.length
            });
        }
        // HB-1018 addendum 53: a non-finite expiry was emitted
        // verbatim (expiresAt=NaN) — the host's countdown math
        // inherits whatever rides here.
        // HB-982 addendum 105: finite is not enough — an expiry
        // in the past (or outside the epoch-ms domain entirely)
        // was emitted as a live challenge. The expiry must be a
        // safe-integer epoch-ms reading still in the future.
        if (expiresAt !== undefined &&
            (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() || expiresAt > MAX_CHALLENGE_EXPIRES_AT_MS)) {
            throw new errors_js_1.SessionError('bad-challenge', 'a pairing challenge expiresAt must be a future epoch-millisecond time when present');
        }
        const expectedState = kind === 'qr' ? 'awaiting-scan' : 'awaiting-code';
        if (this.machine.state !== expectedState) {
            throw new errors_js_1.SessionError('bad-challenge-state', `a ${kind} challenge cannot be issued while pairing is ${this.machine.state}`, {
                state: this.machine.state,
                kind
            });
        }
        this.transition('challenge-reissued');
        // HB-1033 addendum 2: transition() emits pairingState
        // synchronously, and a listener may switch the channel
        // or start end() before this frame resumes — emitting
        // then would hand the host a challenge the machine no
        // longer awaits (or one from a closing client). Act
        // on the state the machine is actually in now, the
        // HB-1033 addendum 1 pattern.
        if (this.ended || this.machine.state !== expectedState) {
            return;
        }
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
            throw new errors_js_1.SessionError('bad-pairing-channel', `a pairing channel must be 'scan' or 'code', got ${(0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(mode), 512)}`);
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
        // HB-1033 addendum 1: transition() emits synchronously,
        // and a pairingState listener may switch the channel
        // straight back before this frame resumes — acting on
        // the captured mode then paused the chain the inner
        // switch had just started, freezing awaiting-scan with
        // no timer. Act on the state the machine is actually
        // in now.
        if (this.machine.state === 'awaiting-scan') {
            this.maybeStartQrChain();
        }
        else if (this.machine.state === 'awaiting-code') {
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
        // HB-611 addendum 2: strip the provisional pairing markers
        // at this single write point — registered credentials never
        // carry them (creds.ts type promise), or the next reconnect
        // treats the session as provisional and a restart drops
        // `me` entirely.
        // HB-1004 addendum 187: the spread reads every own
        // enumerable getter on host-supplied rawCreds — a
        // throwing accessor escaped raw before normalization
        // could refuse it structured.
        let stripped;
        try {
            stripped = { ...rawCreds };
        }
        catch {
            throw new errors_js_1.SessionError('bad-credentials', 'the pairing credentials could not be read (an accessor threw)');
        }
        delete stripped.pairingCode;
        delete stripped.pairingCodeRef;
        delete stripped.pairingCodeGeneratedAt;
        delete stripped.pairingEphemeralKeyPair;
        const normalized = (0, creds_js_1.normalizeCredentials)(stripped);
        // HB-611 addendum 3: registered means complete creds —
        // normalizeCredentials deliberately allows `me` to be
        // absent (an unregistered set), but a pairing completion
        // without the server-issued identity used to promote
        // straight to registered. The next reconnect then ran
        // the registration handshake against a `registered`
        // machine, burned its attempt budget to `failed`, and a
        // restart forced a full re-pairing of a device the
        // server still considers registered. Refuse before any
        // transition: no identity, no completion.
        if (!normalized.me) {
            throw new errors_js_1.SessionError('bad-credentials', 'pairing completion requires the server-issued identity (me) in the credentials');
        }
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
        // The pending pairing-code state ends BEFORE the
        // persistence unit below starts (HB-750 add. 2): its
        // expiry timer must never fire mid-reseed or mid-save
        // and roll the just-issued credentials back to the
        // pre-request snapshot while this completion is still
        // in flight.
        this.pairingCodeManager.markPairingCompleted();
        if (this.ownedSignalProvider) {
            try {
                await this.ownedSignalProvider.reseedIdentity(signalSeedOf(normalized));
            }
            catch (err) {
                // HB-750 addendum 4: reseed and save are one
                // persistence unit. A reseed failure used to
                // throw before unpersistedRegistration was
                // set, so a reconnect promoted the in-memory
                // registration with the provider still seeded
                // from the old identity and nothing persisted
                // — a restart then lost the registration.
                // Mark it unpersisted exactly like a save
                // failure: the reconnect path retries the
                // reseed and the save before it may promote.
                this.currentCreds = normalized;
                this.unpersistedRegistration = true;
                throw new errors_js_1.SessionError('creds-save-failed', `credentials could not be persisted: the signal identity reseed failed: ${safeErrorMessage(err)}`);
            }
        }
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
            throw new errors_js_1.SessionError('creds-save-failed', `credentials could not be persisted: ${safeErrorMessage(err)}`);
        }
        if (this.currentCreds !== normalized && !sameRegistration(this.currentCreds, normalized)) {
            // A rollback (cancel/expiry on a still-live pending, or a
            // shutdown restore) replaced the credentials while the save
            // was in flight: the saved set is no longer the live one,
            // so announcing it would contradict creds() and the store.
            // HB-750 addendum 3: object identity alone is not the
            // rollback signal — when the transport drops mid-save
            // and the reconnect promotes this same registration,
            // its session-bookkeeping writes (props hash, app-state
            // marks) replace the creds OBJECT with a snapshot of
            // the same registration, and the identity guard read
            // that promotion as a rollback, refusing a completion
            // whose session stands registered and live. Compare
            // the registration identity (me.id + key fingerprint);
            // only a genuinely different registration is a
            // rollback.
            throw new errors_js_1.SessionError('pairing-cancelled', 'the pairing credentials were rolled back while the completion save was in flight', {
                state: this.machine.state
            });
        }
        if (this.ended || this.machine.state === 'closed') {
            // end() (or another lifecycle step) moved the machine while
            // the store write was in flight: the credentials are saved,
            // but announcing them or registering on a closed client
            // would resurrect a session the host already shut down.
            throw new errors_js_1.SessionError('client-closed', 'the client was closed while pairing completed', { state: this.machine.state });
        }
        if (this.machine.state === 'failed') {
            // HB-750 addendum 5: the transport dropped mid-save
            // and the reconnect attempt budget exhausted into
            // `failed` before the save landed — but the save DID
            // land: the server-issued registration stands
            // persisted with `me` filled, and the charges that
            // exhausted the budget were reconnect failures
            // during this very completion, not a pairing
            // rejection. Throwing client-closed here stranded
            // a completed pairing in `failed` (a retry refused
            // pairing-not-awaiting; only a manual resetPairing
            // recovered). The completed pairing supersedes the
            // spent budget exactly as validation-ok from
            // `validating` clears the window: announce the
            // creds, clear the window through the reset edge,
            // and re-arm the reconnect so the session promotes
            // through the ordinary handshake validation.
            this.events.emit('creds', { creds: publicCredsView(normalized) });
            if (this.ended || this.machine.state === 'closed') {
                throw new errors_js_1.SessionError('client-closed', 'the client was closed while pairing completed', { state: this.machine.state });
            }
            this.pairingCodeManager.markPairingCompleted();
            this.transition('reset');
            this.reconnectTimer.reset();
            if (this.reconnectEnabled) {
                this.events.emit('connection', { state: 'reconnecting' });
                this.reconnectTimer.schedule();
            }
            return;
        }
        if (this.machine.state === 'registered') {
            // A transport drop mid-save already promoted the session
            // through the reconnect handshake (HB-750): the client was
            // never closed, so the completion stands — announce the
            // credentials and end the pending pairing instead of
            // throwing a misleading client-closed and leaving the
            // pending expiry to roll registered credentials back.
            this.events.emit('creds', { creds: publicCredsView(normalized) });
            // HB-690 addendum 5: the creds emit is synchronous —
            // an end() from its listener started teardown, and
            // announcing completion past it resolves success
            // on a closing client. The credentials are saved;
            // the next start promotes them.
            if (this.ended || this.machine.state === 'closed') {
                throw new errors_js_1.SessionError('client-closed', 'the client was closed while pairing completed', { state: this.machine.state });
            }
            this.pairingCodeManager.markPairingCompleted();
            // HB-1035 addendum 22: housekeeping waits for the
            // success stanza; when it already landed during the
            // save, launch now, otherwise the success handler
            // launches it on arrival. HB-898 addendum 4: the
            // gate names a live transport — post-detach both
            // sides are undefined and bare equality passed
            // vacuously.
            if (this.transport !== undefined && this.successForTransport === this.transport) {
                this.onRegistered();
            }
            return;
        }
        if (this.machine.state !== 'validating') {
            // The transport dropped mid-save and the reconnect is still
            // in flight (recovering/connecting/handshake): the saved
            // credentials stand and the pending pairing is over; the
            // reconnect's post-handshake path performs the promotion
            // to registered (and onRegistered) when it lands.
            this.events.emit('creds', { creds: publicCredsView(normalized) });
            if (this.ended || this.machine.state === 'closed') {
                throw new errors_js_1.SessionError('client-closed', 'the client was closed while pairing completed', { state: this.machine.state });
            }
            this.pairingCodeManager.markPairingCompleted();
            return;
        }
        this.events.emit('creds', { creds: publicCredsView(normalized) });
        // HB-690 addendum 5: same re-check on the validating
        // branch — without it, validation-ok announced
        // `registered` after end() had already begun and
        // completePairing resolved on the closing client.
        if (this.ended || this.machine.state === 'closed') {
            throw new errors_js_1.SessionError('client-closed', 'the client was closed while pairing completed', { state: this.machine.state });
        }
        // A pending pairing-code request ends here, on the pair-success
        // path — without rollback: the credentials just saved are the
        // registered ones (the companion handler itself never registers).
        this.pairingCodeManager.markPairingCompleted();
        this.transition('validation-ok');
        // HB-1035 addendum 22: same success gate as the
        // registered branch above — the success stanza that
        // follows pair-success launches the housekeeping.
        if (this.transport !== undefined && this.successForTransport === this.transport) {
            this.onRegistered();
        }
    }
    async requestPairingCode(phoneNumber, customCode) {
        // HB-731 add. 1: a request started AFTER end() was never
        // refused — the manager staged provisional credentials, the
        // query failed not-open, and the rollback then wrote the
        // pre-request snapshot into the shared store, overwriting
        // a successor client's registered credentials. Refuse a
        // closed client up front, mirroring query()/prewarm().
        if (this.ended) {
            throw new errors_js_1.SessionError('client-closed', 'the client has been closed');
        }
        // Phone normalization runs at this boundary first
        // (the manager re-normalizes harmlessly): a malformed
        // number takes its own verdict whatever the pairing
        // state, and never switches the channel on its way
        // to refusal.
        (0, pairing_code_js_1.normalizePairingPhone)(phoneNumber);
        // HB-1033 addendum 4: the custom code takes the same
        // validate-before-switch pattern — validated only
        // inside the manager, a bad code switched the machine
        // to awaiting-code and paused the QR chain before
        // refusing, wedging the attempt with no pending code
        // and no deadline.
        if (customCode !== undefined) {
            (0, pairing_code_js_1.validatePairingCustomCode)(customCode);
        }
        // HB-1033 addendum 3: a code request in scan mode
        // switches the machine's channel first — the QR
        // chain pauses (refs kept) instead of cycling on
        // beside a pending code until its exhaustion drops
        // the transport mid-pending. Outside an awaiting
        // state there is no channel to request on.
        const state = this.machine.state;
        if (state === 'awaiting-scan') {
            this.switchPairingChannel('code');
        }
        else if (state !== 'awaiting-code') {
            throw new errors_js_1.SessionError('pairing-not-awaiting', `a pairing code can only be requested while awaiting a challenge, not while pairing is ${state}`, {
                state
            });
        }
        try {
            return await this.pairingCodeManager.requestPairingCode(phoneNumber, customCode);
        }
        catch (err) {
            this.chargePairingCodeFailure(err);
            throw err;
        }
    }
    /**
     * HB-721 addendum 6: a classified pairing-code failure
     * (429, node error, no-ref, query failure/timeout, save
     * failure) charges one attempt against the PairingMachine
     * budget — the code channel used to spend nothing, so a
     * host loop after a 429 hit the server without bound and
     * the machine never reached `failed`. Host-input and
     * conflict verdicts charge nothing. When the charge
     * spends the budget the machine drives to `failed`
     * through the ordinary edges and the transport closes,
     * so the cooldown and resetPairing() escape apply to
     * this channel exactly as to the others.
     */
    chargePairingCodeFailure(err) {
        // HB-609 addendum 120: the charge keys on the
        // attempt's origin, not the channel the
        // machine sits in when the failure lands —
        // a pairingState listener switching back to
        // scan during requestPairingCode (or a host
        // switch mid-flight) left every 429
        // uncharged, so the budget never spent and
        // a host loop hit the server without bound.
        // Either awaiting channel charges; a machine
        // that already left the awaiting states
        // (registered, failed, closed) does not.
        if (this.ended ||
            (this.machine.state !== 'awaiting-code' && this.machine.state !== 'awaiting-scan') ||
            !isKernelError(err)) {
            return;
        }
        const chargeCodes = new Set([
            'session/rate-limited',
            'session/node-error',
            'session/pairing-no-ref',
            'session/pairing-query-failed',
            'session/pairing-query-timeout',
            'session/creds-save-failed',
            // HB-1028 addendum 3: the post-gate local
            // failures refund the reissue budget (no
            // pending state was born), so the attempt
            // budget is what bounds their repetition —
            // and the exhausted refusal itself charges:
            // it reaches this gate only with no pending
            // pairing (a live pending conflicts
            // earlier), so charging it drives the
            // machine to `failed` and the reset edge
            // instead of wedging awaiting-code with a
            // spent reissue budget, no pending, and no
            // timer (the QR channel's 408 parity).
            'session/clock-failed',
            'session/pairing-timer-failed',
            'session/pairing-host-failed',
            'session/challenge-reissue-exhausted'
        ]);
        if (!chargeCodes.has(err.code)) {
            return;
        }
        const exhausted = this.machine.chargeAttempt();
        this.persistPairingWindow();
        if (!exhausted) {
            return;
        }
        try {
            this.transition('attempt-failed', false);
            if (this.machine.can('attempts-exhausted')) {
                this.transition('attempts-exhausted');
            }
        }
        catch {
            // The machine already moved; the close below stands.
        }
        this.closeForServer(408, 'pairing-attempts-exhausted');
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
        // HB-721 addendum 7: the reset cancels the failed
        // attempt's pending pairing-code — pending record,
        // expiry timer and rollback snapshot used to survive
        // into the next attempt, whose code request then met
        // the dead attempt's conflict (or its timer rolled
        // the old snapshot over the new attempt).
        this.pairingCodeManager.resetPendingPairing();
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
        // HB-705 addendum 2: a disposed client mints
        // nothing — the rotation used to run the provider
        // mint after dispose() and commit a signed
        // pre-key no live session could publish. Refuse
        // structured like every other post-close surface;
        // the pass re-checks below for an end() landing
        // while this pass queues on the chain.
        if (this.ended) {
            throw new errors_js_1.SessionError('client-closed', 'the client has been closed');
        }
        await this.runPreKeyPass(async () => {
            if (this.ended) {
                throw new errors_js_1.SessionError('client-closed', 'the client has been closed');
            }
            try {
                const resolved = await this.boundPreKeyCall(() => this.signal.ownPreKeyBundle({ oneTimeCount: 0, rotateSignedPreKey: true }), 'ownPreKeyBundle');
                // HB-895 add. 5: a malformed resolved bundle fails the
                // pass with the structured code on the event channel,
                // not as a raw TypeError degraded to 'unknown'.
                const bundle = snapshotOwnPreKeyBundle(resolved);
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
                // HB-705 faset 1: the rotation may already have committed
                // locally before the upload threw (iq error, timeout, drop
                // mid-upload) — mark it unpublished so the next
                // replenishment pass uploads it instead of taking the
                // 'sufficient' early return past it.
                this.unpublishedSignedRotation = true;
                this.events.emit('prekeys.upload', { status: 'failed', code: isKernelError(err) ? err.code : 'unknown' });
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
        try {
            return await this.raceWithBound(this.hostCall(call, 'prekey-bundle-failed', `the signal provider call "${operation}" failed`), this.connectTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS, new errors_js_1.SessionError('prekey-call-timeout', `the signal provider did not answer "${operation}" within ${this.connectTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS}ms`, { operation }));
        }
        catch (err) {
            // HB-895 addendum 10: hostCall wraps only the
            // synchronous throw — an ASYNC rejection from the
            // provider crossed the race raw, with no code.
            // Normalize it like the synchronous leg: a
            // structured error keeps its identity, anything
            // else becomes this boundary's verdict.
            if (isKernelError(err)) {
                throw err;
            }
            throw new errors_js_1.SessionError('prekey-bundle-failed', `the signal provider call "${operation}" failed: ${safeErrorMessage(err)}`, { operation });
        }
    }
    /** The upload half of a pre-key pass, bounded the same way (HB-846): its provider reads ride the same chain. */
    async boundPreKeyUpload(promise) {
        return this.raceWithBound(promise, this.connectTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS, new errors_js_1.SessionError('prekey-upload-timeout', `uploading the pre-key bundle did not settle within ${this.connectTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS}ms`));
    }
    /** Registered-state entry point: start the rotation timer and kick one deduplicated replenishment pass. */
    onRegistered() {
        // HB-750 addendum 3: one announcement per connection.
        // A completion whose save spanned a drop-and-reconnect
        // promotion reaches its registered branch after the
        // reconnect already announced this connection — a
        // second launch would duplicate the housekeeping
        // queries and the resync trigger on the same socket.
        const transport = this.transport;
        if (transport !== undefined) {
            if (this.registeredForTransport === transport) {
                return;
            }
            this.registeredForTransport = transport;
        }
        this.stopQrChain();
        this.startSignedPreKeyRotation();
        // HB-1026: the post-login housekeeping the healthy wire flow
        // performs — unified-session telemetry, the init queries,
        // the pre-key count, passive 'active', presence
        // 'available', then the key-bundle digest — all
        // fire-and-forget with the no-orphan catch: a failed
        // announcement must not fail registration, and the keepalive
        // holds the socket either way.
        void this.runRegisteredHousekeeping().catch(() => {
            // Best-effort housekeeping; nothing further to surface.
        });
        // HB-1035 addendum 60: registration DOES resync —
        // the recorded healthy flow syncs its collections on
        // open. Addendum 59 removed this trigger on the
        // theory that a proactive sync clears the server
        // dirty bits before the dirty stanza; the seeded
        // diag.23 field run falsified that theory (no sync
        // iq at all, dirty still absent, ping still
        // withheld, and unlike diag.21 no post-ping frames
        // arrived). The open-time sync is donor behavior
        // and partially opens establishment (diag.21:
        // offline preview, live messages, post-ping
        // frames); the remaining gate is frame surfacing
        // (addendum 58). Drain completion still does not
        // resync (addendum 59's second removal stands).
        this.triggerAppStateResync();
        // HB-1035 addendum 14 (facet 5): registered
        // housekeeping has launched — replay the ib stanzas
        // queued from the early-frame window. Addendum 22
        // moved the launch behind the success stanza, so the
        // replay rides the same gate instead of firing in the
        // pre-success window.
        this.replayPreOpenIb();
    }
    async runRegisteredHousekeeping() {
        // HB-1035 addendum 57: the recorded healthy flow runs
        // the establishment legs SEQUENTIALLY — pre-key count,
        // upload, passive 'active', key-bundle digest — and
        // only then announces (unified session, init queries,
        // presence). Field captures diag.17-20 show the
        // parallel launch completing every leg yet drawing no
        // dirty stanza, no ping answer, and the ~50s
        // establishment close: the server tracks the order,
        // and passive-active ahead of the pre-key upload
        // leaves the session unestablished. Each leg stays
        // best-effort — a failed leg does not park the rest —
        // but a leg launches only after its predecessor
        // settles.
        const serverCount = await this.queryServerPreKeyCount().catch(() => undefined);
        if (!this.ended && this.isOpen) {
            await this.ensurePreKeyUpload({ count: serverCount }).catch(() => {
                // ensurePreKeyUpload reports failures on the
                // 'prekeys.upload' event and never throws by
                // design; this catch is the no-orphan guarantee
                // should that contract ever break.
            });
        }
        await this.query({
            tag: 'iq',
            attrs: { to: iq_js_1.SERVER_JID, type: 'set', xmlns: 'passive' },
            content: [{ tag: 'active', attrs: {} }]
        }).catch(() => {
            // Best-effort announcement; the steps below still run.
        });
        await this.digestKeyBundle().catch(() => {
            // A failed digest already triggered its upload
            // fallback inside digestKeyBundle; registration
            // stands either way.
        });
        this.sendUnifiedSession();
        // HB-1035 addendum 6: the recorded healthy flow fires the
        // init queries (props, blocklist, privacy) on connection
        // open alongside the announcements below — the field
        // flight shows all three answered within ~1.5 s of open,
        // while sessions that never fired them drew no ping
        // result and died at ~55 s. Best-effort like the rest of
        // the housekeeping: a failed init query must not fail
        // registration.
        const initQueries = this.fireInitQueries ? this.runInitQueries() : Promise.resolve();
        this.sendPresenceAvailable();
        await initQueries;
    }
    /**
     * HB-1035 addendum 6: the post-login init queries of the
     * recorded wire flow — props (abt), blocklist and privacy,
     * launched in that order and settled in parallel. The props
     * reply's hash is persisted so the next props query can echo
     * it; the blocklist/privacy replies are the host services'
     * parsing surface, so the core only fires and settles them.
     * Every failure is swallowed here: housekeeping is
     * best-effort and must not fail registration.
     */
    async runInitQueries() {
        if (this.ended || !this.isOpen) {
            return;
        }
        const storedHash = this.currentCreds?.lastPropHash;
        const props = this.query({
            tag: 'iq',
            attrs: { to: iq_js_1.SERVER_JID, type: 'get', xmlns: 'abt' },
            content: [
                {
                    tag: 'props',
                    attrs: { protocol: '1', ...(storedHash !== undefined ? { hash: storedHash } : {}) }
                }
            ]
        })
            .then(async (reply) => {
            // HB-520 addendum 3: an iq error reply is not a props
            // answer — never persist its hash.
            (0, iq_js_1.requireIqResult)(reply, 'props');
            const propsNode = (0, iq_js_1.childOf)(reply, 'props');
            const hash = propsNode ? (0, iq_js_1.attrOf)(propsNode, 'hash') : undefined;
            if (hash !== undefined && hash !== storedHash) {
                await this.updateSessionCreds({ lastPropHash: hash });
            }
        })
            .catch(() => {
            // Best-effort: the next registration retries.
        });
        const blocklist = this.query({
            tag: 'iq',
            attrs: { to: iq_js_1.SERVER_JID, type: 'get', xmlns: 'blocklist' }
        }).catch(() => {
            // Best-effort: the host service refetches on demand.
        });
        const privacy = this.query({
            tag: 'iq',
            attrs: { to: iq_js_1.SERVER_JID, type: 'get', xmlns: 'privacy' },
            content: [{ tag: 'privacy', attrs: {} }]
        }).catch(() => {
            // Best-effort: the host service refetches on demand.
        });
        await Promise.all([props, blocklist, privacy]);
    }
    /**
     * HB-1035 addendum 6: persist a session-bookkeeping creds
     * patch (sync marks, props hash) through the same bounded
     * save + post-save 'creds' event the registration paths use.
     * A snapshot refusal (a malformed wire value) propagates to
     * the caller's best-effort catch, never into the receive
     * loop.
     */
    /** HB-1050 addendum 3: session-creds patches serialize on this chain (see updateSessionCreds). */
    sessionCredsChain = Promise.resolve();
    updateSessionCreds(patch, lateHooks) {
        // HB-1050 addendum 3: patches serialize. Two
        // overlapping patches used to interleave: B read
        // `previous` = A's unpersisted set, A's save failed
        // (no rollback — B had superseded), B's save failed
        // and rolled memory back to A — a set the store
        // never held, breaking addendum 2's invariant on
        // the double failure. Serialized, B reads its
        // previous only after A's verdict lands.
        // HB-1050 addendum 6 (fix1683): a caller whose
        // decision depends on the persist verdict (the QR
        // ADV mint/rotation) passes late hooks — a save
        // timeout rejects this promise as an unknown
        // outcome, and the hooks carry the late verdict
        // the caller must decide on instead.
        const run = this.sessionCredsChain.then(() => this.updateSessionCredsOnce(patch, lateHooks));
        this.sessionCredsChain = run.catch(() => { });
        return run;
    }
    async updateSessionCredsOnce(patch, lateHooks) {
        if (!this.currentCreds || this.ended) {
            return;
        }
        const previous = this.currentCreds;
        const next = (0, creds_js_1.snapshotCredentials)({ ...previous, ...patch });
        this.currentCreds = next;
        try {
            await this.saveCredsBounded(next, {
                // HB-924 vs HB-1050 addendum 2: a save TIMEOUT is an
                // unknown outcome, not a failure verdict — the write
                // may still land, and rolling memory back on the
                // timeout let the HB-924 repair overwrite the late
                // landing with the rolled-back set, losing the
                // update. Keep `next` live on timeout; roll back
                // only if the write later rejects for real, and emit
                // when it lands.
                onLateSuccess: () => {
                    if (!this.ended && this.currentCreds === next) {
                        this.events.emit('creds', { creds: publicCredsView(next) });
                        this.maybeResendPresence();
                    }
                    // HB-1050 addendum 6 (fix1683): the
                    // caller's late verdict rides after
                    // the creds bookkeeping — the
                    // landing is proven either way, and
                    // the caller re-judges its own
                    // liveness (chain generation, the
                    // secret still live) before acting.
                    lateHooks?.onLateSuccess?.();
                },
                onLateFailure: () => {
                    if (this.currentCreds === next) {
                        this.currentCreds = previous;
                    }
                    lateHooks?.onLateFailure?.();
                }
            });
        }
        catch (err) {
            if (isSessionErrorValue(err) && err.code === 'session/creds-save-timeout') {
                throw err;
            }
            // HB-1050 addendum 2: memory must not run ahead of
            // the persist verdict. A failed save used to leave
            // `next` live in memory, so the next decision read
            // it as the persisted state — the account-sync
            // mark was never re-saved, and a minted ADV secret
            // rode the next QR unpersisted (addendum 1). Roll
            // memory back to the last persisted set (unless a
            // newer write already superseded this one), then
            // surface the failure to the caller as before.
            if (this.currentCreds === next) {
                this.currentCreds = previous;
            }
            throw err;
        }
        // HB-1050 addendum 2: emit only the set that is still
        // live. A pairing-code rollback landing during the
        // save replaced currentCreds, and emitting `next`
        // afterwards announced a provisional set the store
        // no longer holds as the final creds event.
        if (this.ended || this.currentCreds !== next) {
            return;
        }
        this.events.emit('creds', { creds: publicCredsView(next) });
        // HB-1035 addendum 14 (facet 4): a creds change is the
        // one choke point a post-open name arrival/change can
        // pass through — re-announce presence when it moved.
        this.maybeResendPresence();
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
    /**
     * HB-1035 addendum 14 (facet 4): announce presence
     * 'available' unconditionally at registration — the name
     * attribute rides only when a name is known. The name gate
     * this replaces left an unnamed companion permanently
     * unannounced: the recorded flow announces availability at
     * open and lets the name follow when it lands.
     */
    sendPresenceAvailable() {
        if (!this.announcePresence || !this.isOpen || this.ended) {
            return;
        }
        const name = this.currentCreds?.me?.name;
        // HB-914 addendum 17: the announce path used to strip
        // only '@' — a 5000-character or control-carrying
        // creds name rode the presence stanza verbatim while
        // PresenceService refused the same name. Both
        // announce paths take the one announced-name verdict
        // (length cap + forbidden class, HB-914 addendum 11).
        const announced = announcedPresenceNameOf(name) ?? '';
        try {
            this.sendNode({
                tag: 'presence',
                attrs: { ...(announced.length > 0 ? { name: announced } : {}), type: 'available' }
            });
            this.announcedPresenceName = announced;
        }
        catch {
            // Best-effort announcement, same contract as above.
        }
    }
    /**
     * HB-1035 addendum 14 (facet 4): re-announce presence when
     * the account name arrives or changes after the session
     * opened. Runs off the creds-mutation choke point
     * (updateSessionCreds) and only once an announcement
     * stands on this connection, so a name learned mid-session
     * reaches the server without a reconnect.
     */
    maybeResendPresence() {
        if (!this.isOpen || this.ended || this.announcedPresenceName === undefined || this.machine.state !== 'registered') {
            return;
        }
        const name = this.currentCreds?.me?.name;
        const announced = announcedPresenceNameOf(name) ?? '';
        if (announced !== this.announcedPresenceName) {
            this.sendPresenceAvailable();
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
            attrs: { to: iq_js_1.SERVER_JID, type: 'get', xmlns: 'encrypt' },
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
        const children = isArrayValue(reply.content) ? reply.content : [];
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
        const children = isArrayValue(node.content) ? node.content : [];
        // HB-609 addendum 48: the first pair-device CARRYING a
        // usable ref wins — an empty leading pair-device used
        // to shadow a ref-bearing one behind it in the same
        // stanza and no QR was ever issued. With no usable
        // ref anywhere, the first pair-device still answers
        // the iq exactly as before.
        const pairDevices = children.filter((entry) => typeof entry === 'object' && entry !== null && entry.tag === 'pair-device');
        const pairDevice = pairDevices.find((entry) => this.pairDeviceHasUsableRef(entry)) ?? pairDevices[0];
        if (pairDevice && node.attrs?.type === 'set' && node.attrs?.xmlns === 'md') {
            // HB-609 addendum 123 (fix1231): selection decides
            // only that the iq is answered — refs queue from
            // EVERY pair-device in the stanza, in document
            // order, so a second pair-device's fresh refs are
            // not discarded behind the first usable one.
            this.handlePairDevice(node, pairDevices);
            return;
        }
        const pairSuccesses = children.filter((entry) => typeof entry === 'object' && entry !== null && entry.tag === 'pair-success');
        // HB-609 addendum 124 (fix1232): the first COMPLETABLE
        // pair-success wins (the addendum 48 selection
        // discipline) — a malformed first pair-success used
        // to shadow a completable second one and close the
        // attempt 408. The malformed branch below runs only
        // when no pair-success in the stanza can complete.
        const state = this.machine.state;
        const isCompletablePairSuccess = (candidate) => {
            const identityChildren = isArrayValue(candidate.content) ? candidate.content : [];
            return (node.attrs?.type === 'set' &&
                node.attrs?.xmlns === 'md' &&
                (state === 'awaiting-scan' || state === 'awaiting-code' || state === 'validating') &&
                identityChildren.some((entry) => typeof entry === 'object' &&
                    entry !== null &&
                    entry.tag === 'device-identity' &&
                    isByteArray(entry.content) &&
                    entry.content.length > 0));
        };
        const pairSuccess = pairSuccesses.find((entry) => isCompletablePairSuccess(entry)) ?? pairSuccesses[0];
        if (pairSuccess) {
            // HB-609 addendum 95: only a completable
            // pair-success stops the QR chain — the md set iq
            // carrying device-identity bytes, in an awaiting
            // or validating state. Any other pair-success
            // child (a result iq, no device-identity) stopped
            // the chain and erased the pairDeviceSeen
            // exhaustion witness, wedging awaiting-scan with
            // no timer and no completion the host could land.
            const completable = isCompletablePairSuccess(pairSuccess);
            if (completable) {
                // The QR chain has nothing left to do; completion itself
                // still lands through completePairing().
                this.stopQrChain();
                this.noteServerTime(node);
            }
            else if (state === 'awaiting-scan' || state === 'awaiting-code') {
                // A pair-success that cannot complete is a
                // protocol violation against a live attempt:
                // end it observably like ref exhaustion
                // instead of freezing the chain. In
                // validating, a host completion is already
                // landing and owns the outcome.
                this.stopQrChain();
                this.closeForServer(408, 'pair-success-malformed');
            }
        }
    }
    /**
     * The one decode-and-validate verdict for a pair-device ref
     * (HB-609 addendum 57), shared by selection and handling:
     * selection used to decode lossily and skip the token
     * charset, so a ref handling would reject (invalid UTF-8,
     * a '#' byte) still counted as usable, its pair-device won
     * selection, and a later pair-device carrying a valid ref
     * was never reached — pairing stalled with no QR issued.
     * HB-1032 addendum 2: decode fatally — the lossy toString
     * turned invalid UTF-8 into U+FFFD and the mangled ref
     * still issued as a QR no scan can pair. HB-1032: a ref
     * rides verbatim into the comma-joined QR payload, so
     * whitespace/control/comma bytes would corrupt its segment
     * shape (or inject extra segments), and an unbounded ref
     * makes an unbounded QR — reject the shape and cap each
     * ref. The ref is a token: only the token charset
     * (letters, digits and . _ ~ + / = -) may issue; '#', '?'
     * and U+FFFD are not ref bytes.
     */
    decodePairDeviceRef(entry) {
        let ref;
        if (isByteArray(entry.content)) {
            try {
                ref = new TextDecoder('utf-8', { fatal: true }).decode(entry.content);
            }
            catch {
                ref = undefined;
            }
        }
        else if (typeof entry.content === 'string') {
            ref = entry.content;
        }
        if (ref === undefined ||
            ref.length === 0 ||
            ref.length > QR_REF_MAX_CHARS ||
            /[\s,\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(ref) ||
            !/^[A-Za-z0-9._~+/=-]+$/.test(ref)) {
            return undefined;
        }
        return ref;
    }
    /**
     * Whether a pair-device node carries at least one ref the
     * QR chain would accept (HB-609 addendum 48): the same
     * verdict decodePairDeviceRef gives handling (addendum
     * 57), minus the queue's own dedupe/cap state. HB-795
     * addendum 28: an already-emitted ref is not usable
     * either — selection must skip past a pair-device
     * carrying only stale refs to a later one carrying a
     * fresh ref.
     */
    pairDeviceHasUsableRef(pairDevice) {
        const refNodes = isArrayValue(pairDevice.content) ? pairDevice.content : [];
        for (const entry of refNodes) {
            if (typeof entry !== 'object' || entry === null || entry.tag !== 'ref') {
                continue;
            }
            const ref = this.decodePairDeviceRef(entry);
            if (ref !== undefined && !this.qrEmittedRefs.has(ref)) {
                return true;
            }
        }
        return false;
    }
    handlePairDevice(stanza, pairDevices) {
        this.pairDeviceSeen = true;
        // HB-609 addendum 146: the witness this deadline
        // waited for has landed — the chain (or the
        // exhaustion verdict below) owns the attempt now.
        this.clearAwaitingScanDeadline();
        // HB-1026 addendum 3: queue the refs BEFORE answering
        // the iq. The answer used to go first, and in the
        // early-frame window (cipher up, session not yet open)
        // its sendNode threw not-open and the catch returned
        // before any ref was queued — no QR ever issued, the
        // iq unanswered, the attempt wedged in awaiting-scan.
        // The refs queue first (the pre-open ib pattern); the
        // iq result is owed and flushed once the session
        // opens.
        // HB-609 addendum 123 (fix1231): every pair-device in
        // the stanza queues its refs in document order under
        // the same dedupe and caps — queueing only the
        // selected pair-device's refs drained the chain into
        // a false qr-refs-exhausted close while the stanza
        // itself offered fresh refs.
        const refNodes = [];
        for (const pairDevice of pairDevices) {
            const deviceRefs = isArrayValue(pairDevice.content) ? pairDevice.content : [];
            for (const entry of deviceRefs) {
                refNodes.push(entry);
            }
        }
        for (const entry of refNodes) {
            if (typeof entry !== 'object' || entry === null || entry.tag !== 'ref') {
                continue;
            }
            // HB-609 addendum 57: the shared decode-and-validate
            // verdict — handling must accept exactly the refs
            // selection counted as usable, no more and no less.
            // HB-795 addendum 28: dedupe against the emitted
            // set too — the queue check alone forgot a ref
            // the moment emit shifted it out, so a duplicate
            // pair-device re-queued a stale ref and the chain
            // emitted it twice.
            const ref = this.decodePairDeviceRef(entry);
            if (ref === undefined || this.qrRefs.includes(ref) || this.qrEmittedRefs.has(ref)) {
                continue;
            }
            const queuedChars = this.qrRefs.reduce((total, queued) => total + queued.length, 0);
            if (this.qrRefs.length < QR_REF_LIMIT && queuedChars + ref.length <= QR_REF_QUEUE_MAX_CHARS) {
                this.qrRefs.push(ref);
            }
        }
        // Answer the iq: an unanswered pair-device iq is what
        // made the server drop the pairing session on its
        // timer. Pre-open the answer is owed, not dropped —
        // flushPendingPairDeviceIq sends it at open.
        const id = stanza.attrs?.id;
        // HB-982 addendum 165: the iq id takes the ack path's
        // identifier verdict (1024-char cap, no whitespace/
        // control/lone-surrogate). An unbindable id is not
        // parked pre-open and not echoed verbatim onto the
        // wire at open; the refs above are still processed.
        if (isNonBlankAttr(id)) {
            if (this.isOpen) {
                try {
                    this.sendNode({ tag: 'iq', attrs: { to: iq_js_1.SERVER_JID, type: 'result', id } });
                }
                catch {
                    // The send-poison close path owns a failed handoff.
                    return;
                }
            }
            else if (!this.pendingPairDeviceIqIds.includes(id)) {
                // HB-1026 addendum 5: the owed result queues
                // instead of overwriting a single slot — two
                // pair-device iqs in the early-frame window
                // used to leave the first unanswered, the very
                // condition the addendum 3 answer exists to
                // prevent (the server drops the pairing session
                // on its timer for an unanswered iq). At the
                // cap the oldest owed id drops: the window is
                // one handshake, so the cap is a hostile-server
                // bound, not a shape a real pairing reaches.
                if (this.pendingPairDeviceIqIds.length >= PENDING_PAIR_DEVICE_IQ_LIMIT) {
                    this.pendingPairDeviceIqIds.shift();
                }
                this.pendingPairDeviceIqIds.push(id);
            }
        }
        this.maybeStartQrChain();
        // HB-609 addendum 66: a pair-device whose refs all
        // failed decode (or were already emitted) acked above
        // and then wedged awaiting-scan forever — no chain,
        // no deadline, the host waiting on a QR that can
        // never issue. With no usable ref queued and no
        // chain running, the attempt is exhausted exactly
        // as a drained ref queue is: end it observably.
        if (this.machine.state === 'awaiting-scan' && !this.qrChainActive && this.qrRefs.length === 0 && this.pairDeviceSeen) {
            this.stopQrChain();
            this.closeForServer(408, 'qr-refs-exhausted');
        }
    }
    /** HB-1026 addenda 3 + 5: send every pair-device iq result owed from the early-frame window, oldest first. */
    flushPendingPairDeviceIq() {
        const ids = this.pendingPairDeviceIqIds;
        this.pendingPairDeviceIqIds = [];
        if (ids.length === 0 || !this.isOpen || this.ended) {
            return;
        }
        for (const id of ids) {
            try {
                this.sendNode({ tag: 'iq', attrs: { to: iq_js_1.SERVER_JID, type: 'result', id } });
            }
            catch {
                // The send-poison close path owns a failed handoff.
                return;
            }
        }
    }
    /**
     * Start cycling QR refs when the machine is awaiting a scan.
     * Called from the pair-device handler and again after the
     * handshake opens (refs can arrive as early frames, before the
     * awaiting state is entered). A running chain is never doubled:
     * duplicate pair-device stanzas only appended their refs.
     */
    maybeStartQrChain() {
        if (this.qrChainActive || this.ended || this.machine.state !== 'awaiting-scan') {
            return;
        }
        if (this.qrRefs.length === 0) {
            // HB-609 addendum 81: the switch-back wedge — the
            // chain was paused for the code channel with its
            // last ref already emitted and only the rotation
            // timer outstanding; the pause cleared that timer,
            // and switching back found an empty queue and
            // started nothing: no chain, no deadline, a
            // permanent awaiting-scan wedge. A pair-device
            // already seen with nothing left to emit is
            // exhaustion, ended observably like a drained
            // queue (addendum 66).
            if (this.pairDeviceSeen) {
                this.stopQrChain();
                this.closeForServer(408, 'qr-refs-exhausted');
                return;
            }
            // HB-609 addendum 146: no pair-device seen yet
            // is the other wedge — the handshake opened
            // into awaiting-scan and the server simply
            // never sends one (or its pair-device died
            // before this attempt): no chain, no timer,
            // no close, the attempt never spending its
            // budget. Arm the awaiting-scan deadline: a
            // witness landing first clears it, expiry
            // ends the attempt as the exhaustion it is.
            this.armAwaitingScanDeadline();
            return;
        }
        this.clearAwaitingScanDeadline();
        this.qrChainActive = true;
        this.qrChainGeneration += 1;
        // HB-1026 addendum 4: the first-QR lifetime belongs to
        // the attempt's first emission, not to every chain
        // (re)start — a resume after a channel switch-back
        // re-armed the 60 s first lifetime for a ref the
        // server expires on the ordinary rotation cadence.
        this.emitNextQr(this.qrEmittedRefs.size === 0, this.qrChainGeneration);
    }
    emitNextQr(first, generation) {
        // HB-1033 addendum 1: a superseded frame (its chain was
        // paused, stopped or restarted by a synchronous
        // listener while an outer frame was on the stack) does
        // nothing — stopping here would discard refs the new
        // chain still owns.
        if (generation !== this.qrChainGeneration) {
            return;
        }
        if (this.ended || this.machine.state !== 'awaiting-scan') {
            this.stopQrChain();
            return;
        }
        const ref = this.qrRefs[0];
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
        // HB-1050: the mint used to live in memory only — a
        // restart over the same store minted a DIFFERENT secret
        // under the same noiseKey, so a scan of the earlier QR
        // could never validate. Persist the mint (bounded save
        // + creds event, the session-bookkeeping path) BEFORE
        // the challenge issues; the ref stays queued until the
        // save lands, and a failed save ends the attempt
        // observably instead of issuing an unpersisted secret.
        if (!creds.advSecretKey) {
            const minted = (0, node_crypto_1.randomBytes)(32);
            // HB-1050 addendum 6 (fix1683): a save
            // TIMEOUT is an unknown outcome, not the
            // unpersisted verdict — closing the
            // attempt 500 on it burned a pairing
            // attempt whose secret the slow store
            // then landed, and a store consistently
            // slower than the bound made pairing
            // impossible against a healthy store.
            // The timeout rejection therefore waits
            // for the late verdict: a late landing
            // issues the QR in this same chain
            // generation, a real late failure (the
            // mint rolled back out of the live
            // creds) closes 500 as before.
            const closeUnpersisted = () => {
                if (generation !== this.qrChainGeneration) {
                    return;
                }
                this.stopQrChain();
                this.closeForServer(500, 'qr-adv-unpersisted');
            };
            void this.updateSessionCreds({ advSecretKey: minted }, {
                onLateSuccess: () => {
                    if (generation !== this.qrChainGeneration) {
                        return;
                    }
                    // The landing persisted this mint;
                    // emit only while it is still the
                    // live secret — a superseding
                    // rotation owns its own verdict.
                    if (advSecretKeyEquals(this.currentCreds?.advSecretKey, minted)) {
                        this.emitNextQr(first, generation);
                    }
                },
                onLateFailure: () => {
                    // The rollback removed the mint
                    // (or a superseding write already
                    // persisted a secret of its own,
                    // whose verdict governs): close
                    // only when no secret stands live.
                    if (this.currentCreds?.advSecretKey === undefined) {
                        closeUnpersisted();
                    }
                }
            }).then(() => {
                if (generation !== this.qrChainGeneration) {
                    return;
                }
                this.emitNextQr(first, generation);
            }, (err) => {
                if (isSessionErrorValue(err) && err.code === 'session/creds-save-timeout') {
                    return;
                }
                closeUnpersisted();
            });
            return;
        }
        this.qrRefs.shift();
        const value = this.qrPayloadValue(ref, creds);
        // HB-795 addendum 28: record the emission BEFORE the
        // emit runs host listeners — a listener re-entering
        // with a duplicate pair-device during the emit must
        // already see this ref as emitted. The set stays
        // bounded by QR_REF_LIMIT; the machine's reissue cap
        // (6) keeps real attempts far below it.
        if (this.qrEmittedRefs.size < QR_REF_LIMIT) {
            this.qrEmittedRefs.add(ref);
        }
        const lifetimeMs = this.qrTimeoutMs ?? (first ? DEFAULT_QR_FIRST_TIMEOUT_MS : DEFAULT_QR_TIMEOUT_MS);
        const expiresAt = Date.now() + lifetimeMs;
        // HB-1028: the pairing machine caps QR reissues per attempt
        // (6) well below this queue's bound (QR_REF_LIMIT 32), so a
        // long ref chain — or a budget spent before the chain
        // starts — makes transition() throw here. Unguarded, that
        // throw escaped the rotation timer as an uncaughtException
        // (or was swallowed on the iq route, wedging the chain
        // with qrChainActive stuck true). End the chain the same
        // observable way ref exhaustion does: structured 408.
        // HB-721 addendum 11: record the displayed ref
        // before the emit, like the emitted set above — a
        // companion-reg-refresh landing during the emit
        // must already see this ref as the active one.
        this.activeQrRef = ref;
        this.activeQrExpiresAt = expiresAt;
        try {
            this.transition('challenge-reissued');
            this.events.emit('qr', { value, expiresAt });
        }
        catch {
            // HB-1033 addendum 1: a throw surfacing from a
            // re-entrant listener belongs to the chain that
            // superseded this frame — stopping here would
            // discard the new chain's refs.
            if (generation !== this.qrChainGeneration) {
                return;
            }
            this.stopQrChain();
            this.closeForServer(408, 'qr-refs-exhausted');
            return;
        }
        // HB-1033 addendum 1: the emit above runs host listeners
        // synchronously, and a listener may switch the pairing
        // channel (pausing this chain, or restarting it) before
        // control returns here. Arming the rotation timer
        // unconditionally planted it in awaiting-code, where
        // its firing stopped the chain and discarded the
        // paused refs — or overwrote the restarted chain's
        // timer handle, orphaning that timer. Arm only when
        // this frame's chain is still the live one.
        if (generation !== this.qrChainGeneration || !this.qrChainActive || this.ended || this.machine.state !== 'awaiting-scan') {
            return;
        }
        this.qrTimer = setTimeout(() => {
            this.qrTimer = undefined;
            this.emitNextQr(false, generation);
        }, lifetimeMs);
        this.qrTimer.unref?.();
    }
    /** The QR payload for one ref under the current creds — the ADV secret is read at render time, so a rotation re-renders the same ref with the new secret (HB-721 addendum 11). */
    qrPayloadValue(ref, creds) {
        const platformId = this.payloadOptions.devicePropsPlatformType;
        return (PAIRING_QR_PREFIX +
            [
                ref,
                Buffer.from(creds.noiseKey.publicKey).toString('base64'),
                Buffer.from(creds.identityKey.publicKey).toString('base64'),
                Buffer.from(creds.advSecretKey).toString('base64'),
                String(typeof platformId === 'number' && Number.isInteger(platformId) && platformId >= 0
                    ? platformId
                    : DEFAULT_COMPANION_PLATFORM_ID)
            ].join(','));
    }
    /**
     * HB-609 addendum 146: the awaiting-scan deadline.
     * Armed once per witness-less wait (a repeated arm
     * keeps the first deadline — the wait it bounds
     * began then), for the first-QR lifetime: a
     * pair-device arriving later than the first QR
     * would have lived is not a pairing still in
     * flight. Expiry re-judges the wedge conditions
     * before ending the attempt, so a witness or a
     * chain that landed in the meantime stands.
     */
    armAwaitingScanDeadline() {
        if (this.awaitingScanTimer !== undefined) {
            return;
        }
        const lifetimeMs = this.qrTimeoutMs ?? DEFAULT_QR_FIRST_TIMEOUT_MS;
        this.awaitingScanTimer = setTimeout(() => {
            this.awaitingScanTimer = undefined;
            if (this.ended || this.machine.state !== 'awaiting-scan' || this.pairDeviceSeen || this.qrChainActive) {
                return;
            }
            this.stopQrChain();
            this.closeForServer(408, 'qr-pair-device-timeout');
        }, lifetimeMs);
        this.awaitingScanTimer.unref?.();
    }
    clearAwaitingScanDeadline() {
        if (this.awaitingScanTimer !== undefined) {
            clearTimeout(this.awaitingScanTimer);
            this.awaitingScanTimer = undefined;
        }
    }
    stopQrChain() {
        if (this.qrTimer !== undefined) {
            clearTimeout(this.qrTimer);
            this.qrTimer = undefined;
        }
        this.clearAwaitingScanDeadline();
        this.qrChainActive = false;
        this.qrChainGeneration += 1;
        this.activeQrRef = undefined;
        this.activeQrExpiresAt = undefined;
        this.qrRefs = [];
        // HB-795 addendum 28: the emitted set belongs to the
        // attempt that just ended — a new attempt starts
        // with no ref history, like the queue.
        this.qrEmittedRefs.clear();
        this.pairDeviceSeen = false;
    }
    /** HB-1033: halt QR rotation for a channel switch, keeping queued refs for the switch back. */
    pauseQrChain() {
        if (this.qrTimer !== undefined) {
            clearTimeout(this.qrTimer);
            this.qrTimer = undefined;
        }
        this.clearAwaitingScanDeadline();
        this.qrChainActive = false;
        this.qrChainGeneration += 1;
        // No QR is on display on the code channel — a
        // refresh re-render must not resurrect the paused
        // ref (HB-721 addendum 11).
        this.activeQrRef = undefined;
        this.activeQrExpiresAt = undefined;
    }
    /**
     * HB-721 addendum 11: the server retires the ADV secret
     * behind the displayed QR with a companion-reg-refresh
     * notification. A client that only acks keeps offering
     * a QR built on the retired secret — the phone scans,
     * the link fails, and pair-success never arrives. On
     * the recorded shape (a companion_reg_refresh or
     * pair-device-rotate-qr child) and an unregistered
     * session, rotate the secret, persist it through the
     * session-creds path (which announces the creds
     * event), and re-render the ref on display under the
     * new secret — no ref is consumed, no reissue budget
     * spent, and the rotation timer keeps its deadline.
     * A registered session and every other shape are
     * ignored: the refresh speaks only to a pairing still
     * in flight.
     */
    handleCompanionRegRefresh(node) {
        // HB-1032 addendum 4: the refresh is a server
        // signal — only the server itself (an absent
        // `from`, or the bare server address in either
        // spelling) may rotate the adv secret and
        // re-render the QR. A peer notification carrying
        // the refresh shape rotated the secret mid-
        // pairing, invalidating the QR already scanned
        // or about to be, like every sibling session
        // handler's binding (HB-1032 addendum 1).
        if (this.ended || !isServerStanza(node) || (0, iq_js_1.attrOf)(node, 'type') !== 'companion_reg_refresh') {
            return;
        }
        const content = node.content;
        if (!Array.isArray(content)) {
            return;
        }
        const carriesRefresh = content.some((child) => child !== null &&
            typeof child === 'object' &&
            (child.tag === 'companion_reg_refresh' || child.tag === 'pair-device-rotate-qr'));
        if (!carriesRefresh) {
            return;
        }
        const creds = this.currentCreds;
        if (!creds ||
            this.machine.state === 'registered' ||
            (creds.me !== undefined && !(0, pairing_code_js_1.hasProvisionalPairingMarkers)(creds))) {
            return;
        }
        // The rotation persists before anything renders
        // under it (the HB-1050 mint discipline): a QR
        // carrying an unpersisted secret can never
        // validate after a restart, so a failed save ends
        // the attempt observably instead of re-rendering.
        // HB-1033 addendum 5: both settle branches judge
        // the chain generation captured here, like the
        // mint in emitNextQr — a rotation save settling
        // after its chain was stopped and a successor
        // attempt started used to close the healthy
        // successor with this attempt's 500 (or re-render
        // under its chain), because only `ended` was
        // judged. A superseded rotation settles silently:
        // the successor's own mint owns its secret.
        const generation = this.qrChainGeneration;
        const rotated = (0, node_crypto_1.randomBytes)(32);
        const previousSecret = creds.advSecretKey;
        // HB-1050 addendum 6 (fix1683): the rotation
        // takes the mint's late-verdict discipline — a
        // save timeout waits: a late landing
        // re-renders under the rotated secret, a real
        // late failure (the rotation rolled back to
        // the retired secret) closes 500.
        const closeUnpersisted = () => {
            if (this.ended || generation !== this.qrChainGeneration) {
                return;
            }
            this.stopQrChain();
            this.closeForServer(500, 'qr-adv-unpersisted');
        };
        void this.updateSessionCreds({ advSecretKey: rotated }, {
            onLateSuccess: () => {
                if (generation !== this.qrChainGeneration) {
                    return;
                }
                if (advSecretKeyEquals(this.currentCreds?.advSecretKey, rotated)) {
                    this.rerenderActiveQr();
                }
            },
            onLateFailure: () => {
                if (advSecretKeyEquals(this.currentCreds?.advSecretKey, previousSecret)) {
                    closeUnpersisted();
                }
            }
        }).then(() => {
            if (generation !== this.qrChainGeneration) {
                return;
            }
            this.rerenderActiveQr();
        }, (err) => {
            if (isSessionErrorValue(err) && err.code === 'session/creds-save-timeout') {
                return;
            }
            closeUnpersisted();
        });
    }
    /** Re-render the ref on display under the current creds (HB-721 addendum 11): same ref, same expiry, no budget spent — the challenge did not change, only its secret did. */
    rerenderActiveQr() {
        if (this.ended || this.machine.state !== 'awaiting-scan' || !this.qrChainActive) {
            return;
        }
        const ref = this.activeQrRef;
        const creds = this.currentCreds;
        if (ref === undefined || !creds?.advSecretKey) {
            return;
        }
        this.events.emit('qr', {
            value: this.qrPayloadValue(ref, creds),
            ...(this.activeQrExpiresAt !== undefined ? { expiresAt: this.activeQrExpiresAt } : {})
        });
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
        // HB-1035 addendum 22: the success stanza is the
        // post-login housekeeping trigger (the recorded healthy
        // flow sends no stanza before success). Record the
        // witness for this transport first; a registered
        // session launches housekeeping now, a pairing still
        // persisting its credentials launches it from the
        // completion path once the witness stands.
        this.successForTransport = this.transport;
        if (this.machine.state === 'registered') {
            this.onRegistered();
        }
        // HB-609 addendum 93: the QR chain stops only when
        // pairing is actually done (validating — pair-success
        // already moved the machine — or registered). A
        // success landing in awaiting-scan/awaiting-code is
        // premature: stopping the chain there cleared the
        // refs and the pairDeviceSeen exhaustion guard,
        // wedging the attempt in awaiting-scan with no
        // deadline and no QR ever issued again. The witness
        // above still stands for housekeeping.
        if (this.machine.state === 'validating' || this.machine.state === 'registered') {
            this.stopQrChain();
        }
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
        // HB-1035 addendum 14 (facet 7): the recorded success
        // stanza also carries abprops and companion_enc_static.
        // abprops is the props hash the props query echoes, so
        // it seeds lastPropHash when none is stored yet (the
        // props reply stays the fresher source and overwrites
        // through runInitQueries). companion_enc_static is
        // stored verbatim: no recorded fact ties it to
        // app-state key derivation — those keys derive from the
        // key-share keyData — so it is kept opaque for the
        // surfaces that do consume it, never fed into the key
        // store. mc_ep_version/creation have no recorded
        // consumer in this tree and are not stored. Best-effort
        // like the lid link: a malformed attr never breaks the
        // session, and the creds snapshot boundary has the
        // final say on what persists.
        const patch = {};
        const abprops = node.attrs?.abprops;
        if (typeof abprops === 'string' &&
            abprops.length > 0 &&
            abprops.length <= 256 &&
            this.currentCreds?.lastPropHash === undefined) {
            patch.lastPropHash = abprops;
        }
        const companionEncStatic = node.attrs?.companion_enc_static;
        if (typeof companionEncStatic === 'string' &&
            companionEncStatic.length > 0 &&
            companionEncStatic.length <= 4096 &&
            companionEncStatic !== this.currentCreds?.companionEncStatic) {
            patch.companionEncStatic = companionEncStatic;
        }
        if (Object.keys(patch).length > 0 && this.currentCreds !== undefined) {
            void this.updateSessionCreds(patch).catch(() => {
                // Best-effort bookkeeping; the next success retries.
            });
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
        const children = isArrayValue(node.content) ? node.content : [];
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
     * through to host handlers untouched.
     *
     * HB-1035 addendum 6: the dirty child IS answered here now.
     * The field flight of the healthy flow shows ib/dirty at
     * +1.2 s answered by the clean iq (empty result at +1.4 s),
     * while v3 sessions that left dirty unanswered drew no ping
     * result and died at ~55 s. The recorded clean reply (iq
     * set, xmlns urn:xmpp:whatsapp:dirty) follows the matching
     * sync: for account_sync the clean carries the PREVIOUS
     * persisted sync mark and the new mark is then persisted
     * (a first-ever mark is only persisted — there is no
     * previous sync to vouch for); for groups the participating
     * fetch runs first and the clean follows its success.
     *
     * HB-1035 addendum 14: the account_sync clean now vouches
     * for a sync the core actually performed — with app-state
     * keys stored, the core resync (facet 3) runs before the
     * clean and a failed resync withholds it. The dirty mark
     * still passes to host handlers via the notifications
     * route, and the resync's applied actions surface on the
     * 'appstate-sync' event for host derivation.
     */
    handleIb(node) {
        // HB-1035 addendum 2: ib is a server session stanza like the
        // HB-1032 set — only the server itself may start an offline
        // drain; a peer-spoofed preview must not draw a batch request.
        if (this.ended || !isServerStanza(node)) {
            return;
        }
        // HB-1035 addendum 14 (facet 5): an ib stanza arriving in
        // the early-frame window (cipher up, session not yet
        // open) used to be dropped on the isOpen guard — the
        // server's first offline_preview/dirty could vanish
        // before the session even opened. Queue it instead:
        // nothing is processed pre-open, and the queue replays
        // in arrival order once the session opens.
        if (!this.isOpen) {
            // HB-734 addendum 1: the count cap alone let 16
            // maximum-size stanzas park ~160 MiB for the whole
            // pairing wait. The queue also holds a total byte
            // budget; a stanza that would pass it is dropped
            // like one past the count cap, keeping the first
            // establishment signals.
            if (this.preOpenIbQueue.length < PRE_OPEN_IB_LIMIT) {
                const nodeBytes = estimateBinaryNodeBytes(node);
                if (this.preOpenIbBytes + nodeBytes <= PRE_OPEN_IB_MAX_BYTES) {
                    this.preOpenIbQueue.push(node);
                    this.preOpenIbBytes += nodeBytes;
                }
            }
            return;
        }
        const children = isArrayValue(node.content) ? node.content : [];
        const hasChild = (tag) => children.some((entry) => typeof entry === 'object' && entry !== null && entry.tag === tag);
        if (hasChild('offline')) {
            // Drain complete: the next preview is a new drain window.
            this.offlineBatchRequestedAt = 0;
            // HB-1035 addendum 59: drain completion does NOT
            // resync — the dirty mark is the sync trigger (see
            // the registration note). A drain-triggered sync
            // races dirty delivery the same way.
        }
        // HB-1035 addendum 9: one ib may carry several dirty marks
        // (account_sync + groups) — answer every mark, not just the
        // first child. The cap keeps a hostile stanza bounded.
        // HB-1035 addendum 11: marks of one type answer in
        // arrival order on a per-type chain — concurrent
        // account_sync marks both read the same previous mark
        // and persisted out of order.
        for (const dirty of (0, iq_js_1.childrenNamed)(node, 'dirty', 8)) {
            const type = (0, iq_js_1.attrOf)(dirty, 'type');
            // HB-1035 addendum 36: communities marks take
            // the per-type chain like groups — they are
            // answered now, not dropped.
            if (type !== 'account_sync' && type !== 'groups' && type !== 'communities') {
                void this.handleDirtyMark(dirty).catch(() => {
                    // Best-effort sync duty; never crash the receive loop.
                });
                continue;
            }
            // HB-1035 addendum 14 (3.0.22): coalesce at enqueue.
            // The 8-per-stanza cap never bounded the stanza rate,
            // so a mark flood appended one chain link (and one
            // clean round-trip) per mark, faster than cleans
            // drain. A mark whose type already has a queued link
            // folds into it: account_sync keeps only the newest
            // timestamp (the queued link answers that mark), and
            // the chain never holds more than one queued link
            // per type.
            if (type === 'account_sync') {
                const mark = this.accountSyncMarkOf(dirty);
                if (mark === undefined) {
                    continue;
                }
                if (this.dirtyAccountSyncLatestMark === undefined || mark > this.dirtyAccountSyncLatestMark) {
                    this.dirtyAccountSyncLatestMark = mark;
                }
            }
            // HB-1035 addendum 44: a mark landing
            // while its fetch runs arms the follow-up
            // fetch, whether or not it also queues
            // the link below (the running link's
            // loop consumes the arm; the queued link
            // then coalesces into the follow-up).
            if (type === 'groups' && this.dirtyGroupsFetchInFlight) {
                this.dirtyGroupsRefetchPending = true;
            }
            if (type === 'communities' && this.dirtyCommunitiesFetchInFlight) {
                this.dirtyCommunitiesRefetchPending = true;
            }
            if (this.dirtyMarkQueued.has(type)) {
                continue;
            }
            this.dirtyMarkQueued.add(type);
            const prior = this.dirtyMarkChains.get(type) ?? Promise.resolve();
            const next = prior.then(() => {
                this.dirtyMarkQueued.delete(type);
                return this.handleDirtyMark(dirty);
            });
            const tracked = next.catch(() => {
                // Best-effort sync duty; never crash the receive loop.
            });
            this.dirtyMarkChains.set(type, tracked);
            void tracked.then(() => {
                if (this.dirtyMarkChains.get(type) === tracked) {
                    this.dirtyMarkChains.delete(type);
                }
            });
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
     * HB-1035 addendum 6: answer one ib/dirty mark the recorded
     * way. account_sync: clean with the previous persisted mark
     * (only when one exists), then persist the new mark.
     * groups: run the participating fetch, then clean. Unknown
     * types and malformed marks draw no reply. Every step is
     * best-effort; a failed clean is retried by the server's
     * next dirty mark, never a receive-loop crash.
     */
    /** The validated epoch-seconds mark an account_sync dirty carries, or undefined when the mark is malformed and draws no reply. */
    accountSyncMarkOf(dirty) {
        const rawTimestamp = (0, iq_js_1.attrOf)(dirty, 'timestamp');
        if (rawTimestamp === undefined || !/^\d+$/.test(rawTimestamp)) {
            return undefined;
        }
        const timestamp = Number(rawTimestamp);
        // HB-974 addendum 30: the mark is an epoch-seconds
        // value inside the creds domain — a mark past the
        // ceiling can never persist, so it draws no clean
        // vouching for a sync the store refused.
        if (!Number.isSafeInteger(timestamp) || timestamp > creds_js_1.MAX_EPOCH_SECONDS) {
            return undefined;
        }
        return timestamp;
    }
    async handleDirtyMark(dirty) {
        const type = (0, iq_js_1.attrOf)(dirty, 'type');
        if (type === 'account_sync') {
            const mark = this.accountSyncMarkOf(dirty);
            if (mark === undefined) {
                return;
            }
            if (this.dirtyAccountSyncLatestMark === undefined || mark > this.dirtyAccountSyncLatestMark) {
                this.dirtyAccountSyncLatestMark = mark;
            }
            await this.handleAccountSyncMark();
            return;
        }
        if (type === 'groups') {
            // HB-1035 addendum 11: coalesce inside the window —
            // the fetch and clean already issued cover every
            // mark repeating while they run or just after.
            // HB-1035 addendum 44: a mark that landed
            // DURING the fetch names a change the
            // in-flight snapshot predates, so it arms
            // one follow-up fetch after the clean
            // instead of coalescing into that snapshot;
            // the loop runs it here, and the mark's own
            // queued link then coalesces into the
            // follow-up through the window.
            let again = true;
            while (again) {
                again = false;
                const now = performance.now();
                if (!this.dirtyGroupsRefetchPending && now - this.dirtyGroupsFetchedMonoAt < DIRTY_GROUPS_COALESCE_MS) {
                    return;
                }
                this.dirtyGroupsRefetchPending = false;
                this.dirtyGroupsFetchedMonoAt = now;
                this.dirtyGroupsFetchInFlight = true;
                try {
                    // HB-520 addendum 3: only a result reply means the fetch
                    // happened — an iq error must not draw the clean.
                    const participating = await this.query({
                        tag: 'iq',
                        attrs: { to: iq_js_1.GROUP_SERVER_JID, type: 'get', xmlns: 'w:g2' },
                        content: [
                            {
                                tag: 'participating',
                                attrs: {},
                                content: [
                                    { tag: 'participants', attrs: {} },
                                    { tag: 'description', attrs: {} }
                                ]
                            }
                        ]
                    });
                    (0, iq_js_1.requireIqResult)(participating, 'participating');
                    // HB-1035 addendum 35: the fetched result
                    // reaches the host surface before the clean
                    // vouches for it — the fetch used to be
                    // discarded here, so the clean certified a
                    // sync no cache ever received and the host
                    // refetched what the core had just fetched.
                    this.emitParticipatingSync('groups', participating);
                    await this.sendDirtyClean('groups');
                }
                catch (err) {
                    // A failed fetch re-arms the window: the
                    // server's next mark retries instead of being
                    // coalesced into a fetch that never happened.
                    this.dirtyGroupsFetchedMonoAt = Number.NEGATIVE_INFINITY;
                    this.dirtyGroupsFetchInFlight = false;
                    this.dirtyGroupsRefetchPending = false;
                    throw err;
                }
                this.dirtyGroupsFetchInFlight = false;
                if (this.dirtyGroupsRefetchPending) {
                    again = true;
                }
            }
            return;
        }
        if (type === 'communities') {
            // HB-1035 addendum 36: the recorded parity
            // answers a communities mark with the
            // participating communities fetch, then the
            // `groups` clean. The mark used to draw
            // neither, so the server re-marked it on
            // every reconnect. Coalescing follows the
            // groups window discipline.
            // HB-1035 addendum 44: the communities
            // branch takes the groups follow-up
            // discipline — a mark during the fetch
            // arms one more fetch after the clean.
            let again = true;
            while (again) {
                again = false;
                const now = performance.now();
                if (!this.dirtyCommunitiesRefetchPending && now - this.dirtyCommunitiesFetchedMonoAt < DIRTY_GROUPS_COALESCE_MS) {
                    return;
                }
                this.dirtyCommunitiesRefetchPending = false;
                this.dirtyCommunitiesFetchedMonoAt = now;
                this.dirtyCommunitiesFetchInFlight = true;
                try {
                    const participating = await this.query({
                        tag: 'iq',
                        attrs: { to: iq_js_1.GROUP_SERVER_JID, type: 'get', xmlns: 'w:g2' },
                        content: [
                            {
                                tag: 'participating',
                                attrs: {},
                                content: [
                                    { tag: 'participants', attrs: {} },
                                    { tag: 'description', attrs: {} }
                                ]
                            }
                        ]
                    });
                    (0, iq_js_1.requireIqResult)(participating, 'participating');
                    this.emitParticipatingSync('communities', participating);
                    await this.sendDirtyClean('groups');
                }
                catch (err) {
                    this.dirtyCommunitiesFetchedMonoAt = Number.NEGATIVE_INFINITY;
                    this.dirtyCommunitiesFetchInFlight = false;
                    this.dirtyCommunitiesRefetchPending = false;
                    throw err;
                }
                this.dirtyCommunitiesFetchInFlight = false;
                if (this.dirtyCommunitiesRefetchPending) {
                    again = true;
                }
            }
        }
    }
    /**
     * HB-1035 addendum 14 (3.0.22): answer the newest
     * account_sync mark. Marks coalesce onto dirtyAccountSyncLatestMark
     * at enqueue, so this runs at most once per queued link
     * however many marks folded into it; a mark at or below
     * the one a completed clean already vouched for, replayed
     * inside the coalesce window, draws no second clean (the
     * groups window pattern). The addendum 11 monotonic
     * semantics stand: the persisted mark never regresses,
     * and a mark-equal replay OUTSIDE the window still draws
     * its recorded clean.
     */
    async handleAccountSyncMark() {
        const timestamp = this.dirtyAccountSyncLatestMark;
        if (timestamp === undefined) {
            return;
        }
        if (this.dirtyAccountSyncCleanedMark !== undefined &&
            timestamp <= this.dirtyAccountSyncCleanedMark &&
            performance.now() - this.dirtyAccountSyncCleanedMonoAt < DIRTY_ACCOUNT_SYNC_COALESCE_MS) {
            return;
        }
        try {
            // HB-1035 addendum 14 (facet 3): the account_sync
            // clean vouches that the sync the mark names has
            // happened — with app-state keys stored, the resync
            // runs first and a failed resync draws no clean and
            // persists no mark (the server re-marks, and the
            // retry syncs then). Without keys there is nothing
            // to sync with, so the bookkeeping clean of addendum
            // 6 stands as recorded. Addendum 26: the resync
            // runs either way — keyless, its fetch names the
            // missing keys and the key request leaves; only
            // the clean verdict stays keys-gated.
            const synced = await this.runAppStateResync();
            if (this.appStateKeysAvailable() && !synced) {
                return;
            }
            const previous = this.currentCreds?.lastAccountSyncTimestamp;
            if (previous !== undefined) {
                await this.sendDirtyClean('account_sync', previous);
            }
            // HB-1035 addendum 11: the persisted mark is
            // monotonic — a stale or replayed mark at or below
            // the persisted one still draws its clean (the
            // recorded mark-equal behavior) but never regresses
            // the store into a clean+save ping-pong.
            if (previous === undefined || timestamp > previous) {
                await this.updateSessionCreds({ lastAccountSyncTimestamp: timestamp });
            }
            this.dirtyAccountSyncCleanedMark = Math.max(timestamp, previous ?? timestamp);
            this.dirtyAccountSyncCleanedMonoAt = performance.now();
        }
        catch (err) {
            // A failed clean re-arms the window: the server's
            // next mark retries instead of being coalesced into
            // a clean that never landed.
            this.dirtyAccountSyncCleanedMonoAt = Number.NEGATIVE_INFINITY;
            throw err;
        }
    }
    /**
     * HB-1035 addendum 6: the recorded dirty-clean iq (set,
     * urn:xmpp:whatsapp:dirty). HB-520 addendum 3: a refused clean
     * (iq error) throws, so the account_sync mark is not persisted
     * past a clean the server rejected.
     */
    async sendDirtyClean(type, timestamp) {
        const reply = await this.query({
            tag: 'iq',
            attrs: { to: iq_js_1.SERVER_JID, type: 'set', xmlns: 'urn:xmpp:whatsapp:dirty' },
            content: [
                {
                    tag: 'clean',
                    attrs: { type, ...(timestamp !== undefined ? { timestamp: String(timestamp) } : {}) }
                }
            ]
        });
        (0, iq_js_1.requireIqResult)(reply, 'dirty-clean');
    }
    /**
     * HB-1035 addendum 14 (facet 5): replay the ib stanzas
     * queued before the session opened, in arrival order.
     * Called once the session is open and registered
     * housekeeping has launched, so a replayed dirty mark
     * answers after the init queries the flight shows first.
     * Each replay re-enters handleIb, which re-judges the
     * stanza against the now-open session.
     */
    replayPreOpenIb() {
        if (this.ended || !this.isOpen || this.preOpenIbQueue.length === 0) {
            return;
        }
        const queued = this.preOpenIbQueue;
        this.preOpenIbQueue = [];
        this.preOpenIbBytes = 0;
        for (const node of queued) {
            this.handleIb(node);
        }
    }
    /** HB-1035 addendum 14: whether any app-state sync key is stored. */
    appStateKeysAvailable() {
        return (this.currentCreds?.appStateSyncKeys?.length ?? 0) > 0;
    }
    /**
     * HB-1035 addendum 14 (facet 2): persist the keys a
     * received appStateSyncKeyShare carried. Records merge by
     * keyId (a re-share replaces its record), newest last,
     * capped at MAX_APP_STATE_SYNC_KEYS with the
     * lowest-ranked evicted first (addendum 34; written
     * eviction policy: key rotation keeps the newest
     * keys; an evicted key's patches can no
     * longer verify, which the resync reports as a failed
     * collection rather than adopting unverified state).
     * Resolves only once the merged records are durable; then
     * the resync fires — the key-share landing is one of its
     * recorded triggers, including when ib/offline already
     * passed with no keys stored.
     */
    /** HB-1035 addendum 26: SessionPort subscription for app-state key requests. */
    onAppStateKeyRequest(handler) {
        // HB-989 addendum 2: this registration takes the same
        // gate as onNode — a post-end() subscription is a dead
        // registration the host believes is live, and a
        // non-function or revoked handler pollutes the set for
        // the client's life. Refuse both structured.
        if (this.ended) {
            throw new errors_js_1.SessionError('client-closed', 'cannot subscribe on a closed client', { reason: 'disposed' });
        }
        // fix2444 same-class: see the onNode judgement.
        if (!isLiveFunction(handler) || hasDefinitiveFields(handler)) {
            throw new errors_js_1.SessionError('bad-node-handler', 'onAppStateKeyRequest requires a handler function');
        }
        // HB-676 addendum 152: the registry is refcounted —
        // the plain Set let the first unsubscribe of a
        // doubly-subscribed handler delete the registration
        // the second handle still held. A repeat subscription
        // holds one more reference; the registration leaves
        // only at its last unsubscribe.
        let registration = this.appStateKeyRequestHandlers.get(handler);
        if (registration === undefined) {
            if (this.appStateKeyRequestHandlers.size >= MAX_SESSION_SUBSCRIBERS) {
                throw new errors_js_1.SessionError('bad-node-handler', 'onAppStateKeyRequest registry is at its cap');
            }
            registration = { refs: 0 };
            this.appStateKeyRequestHandlers.set(handler, registration);
        }
        registration.refs += 1;
        // A subscriber arriving after the registration resync
        // already reported missing keys (the messages service
        // starts after connect) must not wait for the next
        // natural trigger: re-fire the resync so the fetch
        // re-reports the gap to a live handler.
        this.triggerAppStateResync();
        let active = true;
        return () => {
            if (!active) {
                return;
            }
            active = false;
            registration.refs -= 1;
            if (registration.refs <= 0 && this.appStateKeyRequestHandlers.get(handler) === registration) {
                this.appStateKeyRequestHandlers.delete(handler);
            }
        };
    }
    /**
     * HB-1035 addendum 26: hand the missing keyIds a fetch
     * reported to the subscribers, once per id per session.
     * A landed share clears its id (noteAppStateSyncKeyShare)
     * so a later loss can request again. Handler failures
     * are contained: a broken subscriber must not break the
     * resync pass that discovered the gap.
     */
    emitAppStateKeyRequest(missingKeyIds) {
        // No subscriber yet (the messages service starts
        // after connect): leave the ids unmarked so the next
        // resync pass re-reports them to a live handler.
        if (this.appStateKeyRequestHandlers.size === 0) {
            return;
        }
        const fresh = [];
        for (const keyId of missingKeyIds) {
            const mark = Buffer.from(keyId).toString('base64');
            if (!this.appStateKeyRequested.has(mark) && fresh.length < 16) {
                // HB-1035 addendum 42: the mark set is capped
                // with FIFO eviction — server-named missing
                // ids accumulated without bound for the
                // client's whole life. An evicted id may be
                // requested again by a later pass, which is
                // the safe direction (a duplicate fetch, never
                // a lost one).
                if (this.appStateKeyRequested.size >= MAX_APP_STATE_KEY_REQUESTED) {
                    const oldest = this.appStateKeyRequested.values().next().value;
                    if (oldest !== undefined) {
                        this.appStateKeyRequested.delete(oldest);
                    }
                }
                this.appStateKeyRequested.add(mark);
                fresh.push(new Uint8Array(keyId));
            }
        }
        if (fresh.length === 0) {
            return;
        }
        // HB-676 addendum 152: emit over a snapshot, hand
        // every handler its own copy of the batch (the shared
        // array let the first handler mutate what the second
        // observed), and settle handler results — the bare
        // try/catch contained only synchronous throws, so an
        // async handler's rejection orphaned.
        for (const handler of [...this.appStateKeyRequestHandlers.keys()]) {
            try {
                (0, thenable_js_1.settleThenable)(handler(fresh.map((keyId) => new Uint8Array(keyId))));
            }
            catch {
                // Contained: the next resync pass re-reports the
                // gap only for ids not yet requested; a throwing
                // subscriber loses this batch, never the session.
            }
        }
    }
    /** HB-1035 addenda 35/36: SessionPort subscription for core participating results. */
    onParticipatingSync(handler) {
        // HB-989 addendum 2: the same registration gate as
        // onAppStateKeyRequest — a post-end() subscription
        // is a dead registration, and a non-function or
        // revoked handler pollutes the set for the
        // client's life.
        if (this.ended) {
            throw new errors_js_1.SessionError('client-closed', 'cannot subscribe on a closed client', { reason: 'disposed' });
        }
        // fix2444 same-class: see the onNode judgement.
        if (!isLiveFunction(handler) || hasDefinitiveFields(handler)) {
            throw new errors_js_1.SessionError('bad-node-handler', 'onParticipatingSync requires a handler function');
        }
        // HB-676 addendum 152: refcounted like
        // onAppStateKeyRequest — the first unsubscribe of a
        // doubly-subscribed handler must not delete the
        // registration the second handle still holds.
        let registration = this.participatingSyncHandlers.get(handler);
        if (registration === undefined) {
            if (this.participatingSyncHandlers.size >= MAX_SESSION_SUBSCRIBERS) {
                throw new errors_js_1.SessionError('bad-node-handler', 'onParticipatingSync registry is at its cap');
            }
            registration = { refs: 0 };
            this.participatingSyncHandlers.set(handler, registration);
        }
        registration.refs += 1;
        let active = true;
        return () => {
            if (!active) {
                return;
            }
            active = false;
            registration.refs -= 1;
            if (registration.refs <= 0 && this.participatingSyncHandlers.get(handler) === registration) {
                this.participatingSyncHandlers.delete(handler);
            }
        };
    }
    /**
     * HB-1035 addenda 35/36: hand one core participating
     * result to the subscribers. Handler failures are
     * contained: a broken subscriber loses this result
     * only — the fetch happened, so the clean that
     * follows still vouches for the fetch itself, and
     * the session never breaks on a subscriber.
     */
    emitParticipatingSync(kind, result) {
        // HB-676 addendum 152: snapshot iteration — an
        // unsubscribe mid-emit must not skip the next
        // subscriber (each handler already receives its own
        // { kind, result } wrapper and a settled result).
        for (const handler of [...this.participatingSyncHandlers.keys()]) {
            try {
                (0, thenable_js_1.settleThenable)(handler({ kind, result }));
            }
            catch {
                // Contained: this subscriber loses the result.
            }
        }
    }
    // ---- tc-token port surface (HB-1069) -------------------------------------
    //
    // The SessionPort tc-token methods delegate to the manager
    // composed at construction. Without a tcTokenStore the
    // manager is absent and every method answers its absent
    // verdict (undefined/false) — the send and presence paths
    // then attach nothing, exactly as before.
    async buildTcTokenNode(jid) {
        return this.tcTokenManager?.buildTcTokenNode(jid);
    }
    async issueTcTokenIfNeeded(jid) {
        if (this.tcTokenManager === undefined) {
            return false;
        }
        return this.tcTokenManager.issueTcTokenIfNeeded(jid);
    }
    async readTcToken(jid) {
        return this.tcTokenManager?.readTcToken(jid);
    }
    async noteAppStateSyncKeyShare(keys, origin) {
        // HB-1035 addendum 30: only this account's own devices
        // may plant app-state keys in the core store. A share
        // whose stanza origin is a peer resolves without
        // intake — the receive path commits it as ordinary
        // content — instead of merging peer-chosen key
        // material over the phone's records. An origin the
        // caller did not state keeps the historical intake
        // (the port's in-tree caller passes it).
        if (origin !== undefined && origin.fromSelf !== true) {
            return;
        }
        if (this.ended) {
            throw new errors_js_1.SessionError('client-closed', 'the client was closed before the app-state key share could be stored');
        }
        if (!this.currentCreds) {
            throw new errors_js_1.SessionError('no-credentials', 'app-state key share arrived before any credentials were loaded');
        }
        // HB-1035 addendum 33: intake isolates per entry.
        // Each entry is validated against the credentials
        // domain (keyId 1..1024 bytes, keyData exactly 32,
        // fingerprint 1..1024 when present, timestamp an
        // epoch-second safe integer within the year-2100
        // ceiling) BEFORE the merge — one entry outside
        // the domain used to fail the whole share at the
        // creds boundary, and redelivery offered the same
        // share to fail identically forever. Unusable
        // entries are skipped and counted; the share
        // refuses whole only when no entry is usable.
        const incoming = [];
        let skipped = 0;
        for (const key of keys) {
            const keyIdLength = isByteArray(key?.keyId) ? bundleByteLength(key.keyId) : -1;
            const keyDataLength = isByteArray(key?.keyData) ? bundleByteLength(key.keyData) : -1;
            const fingerprint = key?.fingerprint;
            const fingerprintPresent = fingerprint !== undefined;
            const fingerprintLength = isByteArray(fingerprint) ? bundleByteLength(fingerprint) : -1;
            const timestampUsable = key?.timestamp === undefined ||
                (typeof key.timestamp === 'number' && Number.isSafeInteger(key.timestamp) && key.timestamp >= 0 && key.timestamp <= creds_js_1.MAX_EPOCH_SECONDS);
            if (keyIdLength < 1 ||
                keyIdLength > 1024 ||
                keyDataLength !== 32 ||
                (fingerprintPresent && (fingerprintLength < 1 || fingerprintLength > 1024)) ||
                !timestampUsable) {
                skipped += 1;
                continue;
            }
            incoming.push({
                keyId: Buffer.from(bundleIntrinsicSubarray(key.keyId, 0, keyIdLength)).toString('base64'),
                keyData: Buffer.from(bundleIntrinsicSubarray(key.keyData, 0, keyDataLength)).toString('base64'),
                ...(fingerprintPresent && isByteArray(fingerprint)
                    ? { fingerprint: Buffer.from(bundleIntrinsicSubarray(fingerprint, 0, fingerprintLength)).toString('base64') }
                    : {}),
                ...(typeof key.timestamp === 'number' ? { timestamp: key.timestamp } : {})
            });
        }
        this.events.emit('appstate-key-share', { accepted: incoming.length, skipped });
        if (incoming.length === 0) {
            throw new errors_js_1.SessionError('bad-credentials', 'an app-state key share carried no usable key entry', { skipped });
        }
        const merged = [...(this.currentCreds.appStateSyncKeys ?? [])];
        for (const record of incoming) {
            const existing = merged.findIndex((entry) => entry.keyId === record.keyId);
            if (existing >= 0) {
                merged.splice(existing, 1);
            }
            merged.push(record);
        }
        // HB-1035 addendum 34: eviction follows the
        // selection rank (addendum 29) — the lowest
        // clamped timestamp leaves first, oldest arrival
        // breaking ties. Arrival-order FIFO used to evict
        // the active key when a historical share pushed
        // the store past the cap, violating the written
        // "newest kept" policy.
        const nowSeconds = Math.floor(Date.now() / 1000);
        while (merged.length > creds_js_1.MAX_APP_STATE_SYNC_KEYS) {
            let victim = 0;
            let victimRank = Math.min(merged[0]?.timestamp ?? 0, nowSeconds);
            for (let index = 1; index < merged.length; index += 1) {
                const rank = Math.min(merged[index]?.timestamp ?? 0, nowSeconds);
                if (rank < victimRank) {
                    victim = index;
                    victimRank = rank;
                }
            }
            merged.splice(victim, 1);
        }
        // The creds snapshot boundary re-validates every
        // record (canonical base64, exact keyData length,
        // caps); the per-entry intake above already held
        // each record to that domain, so a failure here is
        // a boundary disagreement, surfaced structured.
        await this.updateSessionCreds({ appStateSyncKeys: merged });
        // HB-1035 addendum 26: a landed share answers its
        // request — clear the dedupe marks so a later loss
        // of the same key can request it again.
        for (const record of merged) {
            this.appStateKeyRequested.delete(record.keyId);
        }
        this.triggerAppStateResync();
    }
    /** HB-1035 addendum 14 (facet 3): a committed history-sync message is a resync trigger. */
    noteHistorySyncCommitted() {
        this.triggerAppStateResync();
    }
    /**
     * HB-1035 addendum 14 (facet 3): fire the app-state resync
     * when keys are stored. Recorded triggers: key share
     * landing, first history chunk committing, ib/offline
     * drain completion, the account_sync dirty mark, and
     * registration with keys already stored. Fire-and-forget:
     * the run is single-flight and never rejects.
     */
    triggerAppStateResync() {
        if (this.ended || !this.isOpen) {
            return;
        }
        void this.runAppStateResync();
    }
    /**
     * HB-1035 addendum 14: the single-flight resync run.
     * Triggers arriving mid-run queue exactly one more pass;
     * the dirty-clean gate awaits this and reads its verdict.
     * Never rejects — failure is the false verdict plus the
     * 'appstate-sync' event.
     */
    runAppStateResync() {
        if (this.appStateResyncInFlight) {
            this.appStateResyncQueued = true;
            return this.appStateResyncInFlight;
        }
        const run = (async () => {
            let synced = false;
            do {
                this.appStateResyncQueued = false;
                synced = await this.executeAppStateResync();
            } while (this.appStateResyncQueued && !this.ended && this.isOpen);
            return synced;
        })();
        this.appStateResyncInFlight = run;
        const clear = () => {
            if (this.appStateResyncInFlight === run) {
                this.appStateResyncInFlight = undefined;
            }
        };
        run.then(clear, clear);
        return run;
    }
    /**
     * HB-1035 addendum 14: one resync pass — fetch every
     * recorded collection through the patcher (snapshot/patch
     * application and MAC verification live there), persist
     * the adopted states through the creds boundary, and
     * surface the outcome. A pass whose connection died
     * mid-flight (generation moved, session closed) persists
     * and emits nothing; the next trigger on the new
     * connection re-fetches from the persisted versions.
     */
    async executeAppStateResync() {
        if (this.ended || !this.isOpen) {
            return false;
        }
        const generation = this.appStateResyncGeneration;
        let result;
        try {
            result = await this.ensureAppStatePatcher().fetchCollections(appstate_js_1.APP_STATE_COLLECTIONS);
        }
        catch (err) {
            if (generation === this.appStateResyncGeneration && !this.ended) {
                this.events.emit('appstate-sync', {
                    status: 'failed',
                    collections: [],
                    failed: [...appstate_js_1.APP_STATE_COLLECTIONS],
                    code: isKernelError(err) ? err.code : 'unknown'
                });
            }
            return false;
        }
        if (generation !== this.appStateResyncGeneration || this.ended || !this.isOpen) {
            return false;
        }
        // HB-1035 addendum 26: state naming keys we do not
        // hold asks the primary for them; the share landing
        // re-fires this resync, which then adopts.
        if (result.missingKeyIds.length > 0) {
            this.emitAppStateKeyRequest(result.missingKeyIds);
        }
        // Persist the adopted states beside whatever collections
        // earlier passes stored; the creds boundary re-validates
        // the serialized records (hash/map shapes, caps).
        const patcher = this.ensureAppStatePatcher();
        const collections = { ...(this.currentCreds?.appStateCollections ?? {}) };
        let adopted = false;
        for (const fetched of result.collections) {
            const state = patcher.collectionState(fetched.collection);
            if (state === undefined) {
                continue;
            }
            // A collection that adopted nothing (still the
            // pristine version-0 state) and has no earlier
            // persisted record stays absent from the creds:
            // a failed verification must not write state the
            // sync never earned.
            if (state.version === 0 && state.indexValueMap.size === 0 && collections[fetched.collection] === undefined) {
                continue;
            }
            const indexValueMap = {};
            for (const [indexMac, valueMac] of state.indexValueMap) {
                indexValueMap[indexMac] = Buffer.from(valueMac).toString('base64');
            }
            collections[fetched.collection] = {
                version: state.version,
                hash: Buffer.from(state.hash).toString('base64'),
                indexValueMap
            };
            adopted = true;
        }
        try {
            if (adopted) {
                await this.updateSessionCreds({ appStateCollections: collections });
            }
        }
        catch (err) {
            if (generation === this.appStateResyncGeneration && !this.ended) {
                this.events.emit('appstate-sync', {
                    status: 'failed',
                    collections: [],
                    failed: [...appstate_js_1.APP_STATE_COLLECTIONS],
                    code: isKernelError(err) ? err.code : 'unknown'
                });
            }
            return false;
        }
        if (generation !== this.appStateResyncGeneration || this.ended) {
            return false;
        }
        this.events.emit('appstate-sync', {
            status: result.failed.length === 0 ? 'synced' : 'failed',
            collections: result.collections.map((fetched) => ({
                name: fetched.collection,
                version: fetched.version,
                actions: fetched.actions
            })),
            failed: result.failed,
            ...(result.failed.length > 0 ? { code: 'service/app-state-sync-failed' } : {})
        });
        return result.failed.length === 0;
    }
    /**
     * HB-1035 addendum 14: the core patcher over the creds key
     * store. The provider reads the live creds on every call:
     * keys() derives from the newest stored key (greatest
     * share timestamp, latest record on a tie), keysFor()
     * derives from the record a patch/snapshot names, and
     * state() seeds a collection from its persisted record.
     * Derivation is the recorded HKDF construction in
     * services/appstate.ts; key material never leaves the
     * creds boundary except as derived working keys inside
     * the patcher.
     */
    ensureAppStatePatcher() {
        if (this.appStatePatcher !== undefined) {
            return this.appStatePatcher;
        }
        const provider = {
            keys: () => {
                const records = this.currentCreds?.appStateSyncKeys ?? [];
                // HB-1035 addendum 29: a record stamped far in
                // the future (corrupt store, skewed sender
                // clock, replayed share) used to win the
                // active-key selection forever — every genuine
                // later share carries a smaller timestamp.
                // Selection ranks by the timestamp clamped to
                // now, so a future stamp never outranks a
                // present one; ties keep the latest record,
                // which is the genuine share that arrived
                // last. keysFor (per-id decryption) is
                // unaffected.
                const nowSeconds = Math.floor(Date.now() / 1000);
                const rank = (record) => Math.min(record.timestamp ?? 0, nowSeconds);
                let newest;
                for (const record of records) {
                    if (newest === undefined || rank(record) >= rank(newest)) {
                        newest = record;
                    }
                }
                return newest === undefined
                    ? undefined
                    : (0, appstate_js_1.deriveAppStateKeyMaterial)(Buffer.from(newest.keyId, 'base64'), Buffer.from(newest.keyData, 'base64'));
            },
            keysFor: (keyId) => {
                const wanted = Buffer.from(keyId).toString('base64');
                const record = (this.currentCreds?.appStateSyncKeys ?? []).find((entry) => entry.keyId === wanted);
                return record === undefined
                    ? undefined
                    : (0, appstate_js_1.deriveAppStateKeyMaterial)(Buffer.from(record.keyId, 'base64'), Buffer.from(record.keyData, 'base64'));
            },
            state: (collection) => {
                const record = this.currentCreds?.appStateCollections?.[collection];
                if (record === undefined) {
                    return undefined;
                }
                const indexValueMap = new Map();
                for (const [indexMac, valueMac] of Object.entries(record.indexValueMap)) {
                    indexValueMap.set(indexMac, Buffer.from(valueMac, 'base64'));
                }
                return { version: record.version, hash: Buffer.from(record.hash, 'base64'), indexValueMap };
            }
        };
        // HB-1035 addendum 45: external snapshot blobs
        // download through a media service over this same
        // session port — the patcher folds the downloaded
        // SyncdSnapshot, so a large collection's snapshot
        // no longer dies as malformed protobuf.
        this.snapshotMediaService = new media_js_1.MediaService(this);
        this.appStatePatcher = new appstate_js_1.AppStatePatcher(this, provider, this.snapshotMediaService);
        return this.appStatePatcher;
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
        // HB-1035 addendum 3: the ack echoes the stanza's
        // addresses and type onto the wire — a foreign-domain
        // chat drew an ack addressed to a ghost, and ghost
        // participant/recipient/type values rode along
        // verbatim. An unbindable chat draws no ack at all;
        // unbindable echoes are omitted.
        if (!isAckChatAddress(from)) {
            return;
        }
        const attrs = { class: node.tag, id, to: from };
        const participant = node.attrs?.participant;
        if (isNonBlankAttr(participant) && isAckUserAddress(participant)) {
            attrs['participant'] = participant;
        }
        const recipient = node.attrs?.recipient;
        if (isNonBlankAttr(recipient) && isAckUserAddress(recipient)) {
            attrs['recipient'] = recipient;
        }
        const type = ackTypeEcho(node.tag, node.attrs?.type);
        if (type !== undefined) {
            attrs['type'] = type;
        }
        if (node.tag === 'message') {
            const meId = this.currentCreds?.me?.id;
            if (isNonBlankAttr(meId) && isAckUserAddress(meId)) {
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
        // HB-813 addendum 4: a terminal verdict (401/403/
        // 411/440) already recorded for this close outranks
        // every later non-terminal one. One chunk can carry
        // a 401 and then a 515; the unconditional overwrite
        // below resurrected the logged-out session into a
        // reconnect loop. Terminal wins in either order:
        // a later terminal verdict replaces a pending 515,
        // and a later 515 never replaces a pending terminal.
        const pendingTerminal = this.pendingServerClose !== undefined && TERMINAL_SERVER_CLOSE_CODES.has(this.pendingServerClose.code);
        const terminal = TERMINAL_SERVER_CLOSE_CODES.has(code);
        if (terminal) {
            this.serverRestartRequired = false;
        }
        // HB-1053 addendum 1: 515 is the server asking for an
        // immediate restart on a fresh connection — record it
        // so neither the close path nor the attempt-failure
        // path charges the pairing budget for it.
        if (code === 515 && !pendingTerminal) {
            this.serverRestartRequired = true;
            // HB-1053 addendum 2: count the burst. A session
            // that stayed open past the stability window
            // before this 515 was a working session the
            // server legitimately asked to restart — the
            // burst restarts with it.
            // HB-813 addendum 5: one burst step per close —
            // repeated 515 frames for the same transport
            // close do not count again.
            if (this.transport === undefined || this.restart515CountedTransport !== this.transport) {
                // fix1301: the stability window is a duration, so it is
                // measured on the monotonic clock — a forward wall-clock
                // jump used to age a just-opened session past the window
                // and reset the burst, bypassing the burst cap.
                // fix1359 (HB-1053 addendum 7): the same monotonic
                // measure closes the backward-jump twin — the burst
                // used to stick at 1 because the stable window was
                // never reached on the wall clock.
                if (this.isOpen && performance.now() - this.sessionOpenedAt >= RESTART_515_STABLE_MS) {
                    this.restart515Burst = 0;
                }
                this.restart515Burst += 1;
                this.restart515CountedTransport = this.transport;
            }
        }
        this.stopQrChain();
        const transport = this.transport;
        if (!transport || this.ended) {
            return;
        }
        if (!pendingTerminal || terminal) {
            this.pendingServerClose = { code, reason };
        }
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
        this.lastInboundMonoAt = performance.now();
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
            if (performance.now() - this.lastInboundMonoAt > interval + 5_000) {
                this.failureClose = true;
                const transport = this.transport;
                if (transport) {
                    this.closeTransportQuietly(transport);
                }
                return;
            }
            // The iq ping is what actually holds the session: the
            // server answers it, and that answer refreshes
            // the liveness stamp through onTransportData. A failed ping
            // is not fatal by itself — the liveness check above
            // decides when silence becomes a lost connection.
            // HB-1023 addendum 3: one ping in flight at a time —
            // a delayed answer used to pile up a pending ping
            // (slot, timer, wire) per tick while other frames
            // kept liveness green. The liveness check above
            // still runs every tick.
            if (this.keepAlivePingInFlight !== undefined) {
                return;
            }
            const pingToken = {};
            this.keepAlivePingInFlight = pingToken;
            void this.query({
                tag: 'iq',
                attrs: { to: iq_js_1.SERVER_JID, type: 'get', xmlns: 'w:p' },
                content: [{ tag: 'ping', attrs: {} }]
            })
                .catch(() => {
                // Best-effort ping; liveness owns the verdict.
            })
                .then(() => {
                if (this.keepAlivePingInFlight === pingToken) {
                    this.keepAlivePingInFlight = undefined;
                }
            });
        }, interval);
        this.keepAliveTimer.unref?.();
    }
    stopKeepAlive() {
        if (this.keepAliveTimer !== undefined) {
            clearInterval(this.keepAliveTimer);
            this.keepAliveTimer = undefined;
        }
        this.keepAlivePingInFlight = undefined;
    }
    ensurePreKeyUpload(prefetch) {
        // HB-705 addendum 2: a disposed client mints
        // nothing — the replenishment pass shares the
        // rotation's ended guard.
        if (this.ended) {
            return Promise.resolve();
        }
        if (this.preKeyUploadInFlight) {
            return this.preKeyUploadInFlight;
        }
        const run = this.runPreKeyUpload(prefetch);
        this.preKeyUploadInFlight = run;
        const clear = () => {
            if (this.preKeyUploadInFlight === run) {
                this.preKeyUploadInFlight = undefined;
            }
        };
        run.then(clear, clear);
        return run;
    }
    async runPreKeyUpload(prefetch) {
        await this.runPreKeyPass(() => this.executePreKeyUpload(prefetch));
    }
    async executePreKeyUpload(prefetch) {
        // HB-705 addendum 2: a pass queued before end()
        // mints nothing once teardown has begun.
        if (this.ended) {
            return;
        }
        try {
            // Pass one mints no one-time keys: it only guarantees a local
            // signed pre-key exists and reports whether it changed.
            const initialResolved = await this.boundPreKeyCall(() => this.signal.ownPreKeyBundle({ oneTimeCount: 0 }), 'ownPreKeyBundle');
            // HB-895 add. 5: validate the resolved shape before the
            // derefs below (signedPreKeyChanged, preKeys.length).
            const initial = snapshotOwnPreKeyBundle(initialResolved);
            // HB-1035 addendum 14: registered housekeeping already
            // put the count iq on the wire in recorded order; a
            // prefetched count (including its failure verdict,
            // undefined) is consumed instead of re-asking.
            const serverCount = prefetch !== undefined ? prefetch.count : await this.queryServerPreKeyCount();
            if (serverCount !== undefined &&
                serverCount >= PREKEY_SUFFICIENT_COUNT &&
                !initial.signedPreKeyChanged &&
                !this.unpublishedSignedRotation) {
                this.events.emit('prekeys.upload', { status: 'sufficient', serverCount });
                return;
            }
            const resolved = await this.boundPreKeyCall(() => this.signal.ownPreKeyBundle({ oneTimeCount: PREKEY_UPLOAD_COUNT }), 'ownPreKeyBundle');
            const bundle = snapshotOwnPreKeyBundle(resolved, true);
            await this.boundPreKeyUpload(this.uploadPreKeyBundle(bundle));
            this.unpublishedSignedRotation = false;
            this.events.emit('prekeys.upload', {
                status: 'uploaded',
                uploaded: bundle.preKeys.length,
                ...(serverCount !== undefined ? { serverCount } : {})
            });
        }
        catch (err) {
            this.events.emit('prekeys.upload', { status: 'failed', code: isKernelError(err) ? err.code : 'unknown' });
        }
    }
    /** Server-side one-time pre-key count; undefined when the query or its parse fails — the caller then uploads anyway. */
    async queryServerPreKeyCount() {
        try {
            const reply = await this.query({
                tag: 'iq',
                attrs: { to: iq_js_1.SERVER_JID, type: 'get', xmlns: 'encrypt' },
                content: [{ tag: 'count', attrs: {} }]
            });
            // HB-520 addendum 2: an iq error reply carrying a count
            // child is still a refusal; trusting it reported the pool
            // sufficient and skipped replenishment. The throw lands in
            // the catch below: undefined, and the caller uploads.
            (0, iq_js_1.requireIqResult)(reply, 'prekey-count');
            const children = isArrayValue(reply.content) ? reply.content : [];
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
            if (isKernelError(err)) {
                throw err;
            }
            throw new errors_js_1.SessionError('prekey-bundle-failed', `the signal provider call failed during pre-key upload: ${safeErrorMessage(err)}`);
        }
        if (!Number.isInteger(registrationId) || registrationId < 0 || registrationId > 0xff_ff_ff_ff) {
            throw new errors_js_1.SessionError('prekey-bundle-failed', 'the signal provider resolved "registrationId" with a value outside the unsigned 32-bit range');
        }
        // fix2169 (HB-895 addendum 12): a lawful identity key
        // beside a definitive refusal record (acknowledged:false
        // or a non-empty error) must not pin the server-side
        // identity — the provider said the read failed, so the
        // upload refuses before anything is encoded.
        if (identity !== null && typeof identity === 'object' && !isVoidOrObjectAck(identity)) {
            throw new errors_js_1.SessionError('prekey-bundle-failed', 'the signal provider resolved "identityKeyPair" with a definitive refusal record');
        }
        const identityPublicKey = identity !== null && typeof identity === 'object' ? identity.publicKey : undefined;
        // HB-1004 addendum 90: the identity key joins the bundle
        // keys on the intrinsic length — a short key claiming
        // 32/33 through a shadowed length passed this gate.
        if (!isBundlePublicKey(identityPublicKey)) {
            throw new errors_js_1.SessionError('prekey-bundle-failed', 'the signal provider resolved "identityKeyPair" without a 32-byte or 33-byte 0x05-prefixed public key');
        }
        // HB-1026: the recorded upload wire shape — registration, type,
        // identity, list and skey as siblings under the iq. The old
        // v3-invented wrapper (<key><registration-id>…) was never a
        // shape the server accepts. Key values go out as the raw
        // 32-byte form; the signal store's 0x05 type prefix is stripped.
        // HB-1004 addendum 285: every key crosses through the
        // intrinsic subarray into a fresh copy — the identity
        // key is the provider's live view, and its own
        // `subarray` member (shadowed to answer zeros, or to
        // throw) used to corrupt the uploaded identity
        // silently or lose the structured verdict. The prefix
        // byte is judged on the intrinsic copy too.
        const rawKey = (key) => {
            try {
                const length = bundleByteLength(key);
                const copy = new Uint8Array(bundleIntrinsicSubarray(key, 0, length));
                return length === 33 && copy[0] === 0x05 ? copy.subarray(1) : copy;
            }
            catch {
                throw new errors_js_1.SessionError('prekey-bundle-failed', 'a pre-key bundle key could not be copied from the signal provider');
            }
        };
        const node = {
            tag: 'iq',
            attrs: { to: iq_js_1.SERVER_JID, type: 'set', xmlns: 'encrypt' },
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
            // HB-542 addendum 3: coalesce — a tick that finds a
            // rotation already running is dropped, so a slow
            // mint+upload cannot accumulate queued passes.
            if (this.rotationTickInFlight) {
                return;
            }
            this.rotationTickInFlight = true;
            void this.rotateSignedPreKey()
                .catch(() => {
                // rotateSignedPreKey already reports through the
                // 'prekeys.upload' event; nothing may escape the timer.
            })
                .finally(() => {
                this.rotationTickInFlight = false;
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
    transition(event, chargeAttempt = true) {
        const from = this.machine.state;
        const result = this.machine.dispatch(event, { chargeAttempt });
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
    /**
     * HB-1035 addendum 55: the wss connect URL carries the edge
     * routing blob as the ED query parameter (base64url), the
     * donor's socket construction. Without it the connection
     * lands on a generic edge that authenticates the device but
     * does not hold its offline queue or dirty state: field
     * captures diag.17-19 show success + offline count=0, no
     * dirty/offline_preview, ping unanswered, and a ~50s
     * establishment close, while the healthy flight (ED param
     * present) receives dirty, preview, batch, and ping
     * answers. A host-supplied ED parameter is left untouched;
     * ws: urls and absent routing info connect verbatim.
     */
    connectUrl() {
        if (!this.routingInfo || this.routingInfo.length === 0) {
            return this.url;
        }
        let parsed;
        try {
            parsed = new URL(this.url);
        }
        catch {
            return this.url;
        }
        if (parsed.protocol !== 'wss:' || parsed.searchParams.has('ED')) {
            return this.url;
        }
        parsed.searchParams.append('ED', Buffer.from(this.routingInfo).toString('base64url'));
        return parsed.toString();
    }
    buildTransport() {
        let transport;
        try {
            transport = this.transportFactory(this.connectUrl());
        }
        catch (err) {
            if (isKernelError(err)) {
                throw err;
            }
            throw new errors_js_1.SessionError('invalid-transport', 'the transport factory threw instead of returning a transport', {
                reason: safeErrorMessage(err)
            });
        }
        // fix2172 (HB-676 addendum 262): a lawful transport beside
        // a definitive refusal record (acknowledged:false or a
        // non-empty error) is the factory refusing, not a
        // transport to register a session over.
        if (!hasTransportShape(transport) || !isVoidOrObjectAck(transport)) {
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
            this.serverRestartRequired = false;
            this.failureClose = false;
            this.pendingServerClose = undefined;
            this.sendPoisoned = false;
            // HB-726: the old reassembler owns a deadline timer that
            // must not outlive it — replacing it without disposing
            // lets the stale timer fire later and close this fresh,
            // healthy transport. Dispose is idempotent.
            this.reassembler.dispose();
            this.reassembler = this.createReassembler();
            this.earlyFrames = [];
            this.earlyFramesBytes = 0;
            this.earlyFramesDropped = 0;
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
            this.transportOffs.push(this.subscribeTransport(() => transport.onError((error) => {
                // Transport errors surface through the close path and the
                // connect() rejection; no separate public channel exists.
                // HB-891 addendum 4: one error class is actionable
                // here — an asynchronous write failure on the open
                // session. The frame was encrypted (its nonce is
                // spent) but never delivered, so the stream is
                // desynchronized exactly as a synchronous handoff
                // throw leaves it: poison and failure-close
                // instead of letting later sends report success
                // into a stream the peer can no longer read.
                if (this.transport === transport &&
                    this.isOpen &&
                    isKernelError(error) &&
                    error.code === 'transport/send-failed') {
                    this.poisonAfterFailedSend(transport);
                }
            })));
            // A host transport whose connect() never settles must not
            // park connect() forever (HB-771): the default transport
            // bounds itself, but an injected factory's transport is
            // raced against the same connect budget here. The call
            // itself goes through hostCall (HB-895 add. 1): evaluated
            // as a bare race argument, a synchronous throw from the
            // transport escaped before the race was even constructed.
            // HB-1004 addendum 121: a plain async rejection from a
            // host transport's connect() (no `code`) is normalised
            // to the structured connect-failed verdict here — the
            // one port whose failures the caller branches on by
            // code. Structured errors keep their identity.
            // fix2584 (HB-676 addendum 289): a lawful connect ack
            // inside a Promise carrying a definitive field read
            // as connected — hostCall's adoption judges only the
            // settled ack. The container takes the error-only
            // ack's connect-failed verdict before adoption,
            // settled first so its rejection cannot orphan.
            const connectAttempt = this.hostCall(() => {
                const answer = transport.connect();
                if (hasDefinitiveAnswerFields(answer)) {
                    (0, thenable_js_1.settleThenable)(answer);
                    throw new errors_js_1.SessionError('connect-failed', 'the transport refused to connect');
                }
                return answer;
            }, 'connect-failed', 'the transport failed to connect')
                .then((ack) => {
                // HB-676 addendum 181 (fix1889): a false/null ack
                // is the transport's definitive "not connected"
                // verdict — the attempt used to handshake and
                // register over it. It takes the throw path
                // below; a void or object ack stays lawful.
                // Addendum 218 (fix2007): a primitive or array
                // ack is the same verdict, not a connection.
                if (!isVoidOrObjectAck(ack)) {
                    throw new errors_js_1.SessionError('connect-failed', 'the transport refused to connect');
                }
            })
                .catch((err) => {
                if (isKernelError(err)) {
                    throw err;
                }
                throw new errors_js_1.SessionError('connect-failed', `the transport failed to connect: ${safeErrorMessage(err)}`);
            });
            await this.raceWithBound(connectAttempt, this.connectTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS, new errors_js_1.TransportError('connect-timeout', `the transport did not connect within ${this.connectTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS}ms`));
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
            // HB-898 addendum 3: the session gate opens only
            // AFTER the handshake validation below completes
            // (the validation-ok / handshake-done transition).
            // isOpen used to rise first, so the awaited
            // recovered-registration save ran with a half-live
            // session that already accepted sends and queries
            // the machine had not validated yet.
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
                        // HB-750 addendum 4: the reseed is part of
                        // the same persistence unit — a reseed that
                        // failed in finishPairing is retried here,
                        // before the save, so the provider and the
                        // persisted identity cannot diverge (HB-820).
                        if (this.ownedSignalProvider) {
                            try {
                                await this.ownedSignalProvider.reseedIdentity(signalSeedOf(this.currentCreds));
                            }
                            catch (err) {
                                throw new errors_js_1.SessionError('creds-save-failed', `the recovered registration could not be persisted: the signal identity reseed failed: ${safeErrorMessage(err)}`);
                            }
                        }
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
                        // HB-690 addendum 4: the creds emit is
                        // synchronous — a listener calling end()
                        // here must stop the promotion, not watch
                        // validation-ok announce a registration
                        // on a closing client.
                        if (this.ended) {
                            throw new errors_js_1.SessionError('client-closed', 'the client was closed while the recovered registration was being announced', {
                                state: this.machine.state
                            });
                        }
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
            // HB-690 addendum 4: transition() emits
            // pairingState synchronously — a listener calling
            // end() on validation-ok/handshake-done started
            // teardown (isOpen=false in performEnd), and this
            // block then set isOpen=true again, emitted
            // 'open', and resolved connect() on a closing
            // client. Re-check ended before opening.
            if (this.ended) {
                throw new errors_js_1.SessionError('client-closed', 'the client was closed while the session was being validated', {
                    state: this.machine.state
                });
            }
            // HB-898 addendum 4: the same synchronous emit
            // can carry a transport close instead of end()
            // — a pairingState listener closing the
            // transport (or the socket dying inside the
            // validation transition) detached it while
            // `ended` stayed false, the wasOpen gate in
            // onTransportClosed skipped recovery for a
            // session that had never opened, and this
            // block then opened a zombie: connect()
            // resolved registered with no transport and no
            // reconnect ever scheduled. Re-validate the
            // attachment the handshake ran on before
            // opening; the throw takes the ordinary
            // attempt-failed path, which schedules the
            // reconnect the close skipped.
            this.assertTransportAttached(transport);
            this.isOpen = true;
            this.sessionOpenedAt = performance.now(); // fix1301
            // Production storm (2026-12-26): resetting the
            // backoff attempt at every open held a
            // short-lived session (open, then close 428 at
            // once) at the base delay forever — thousands
            // of reconnect banners, escalation never
            // happening. The reset is earned at close time
            // by a session that outlived the stability
            // floor (settleReconnectBackoffReset), the
            // client-layer twin of the WsTransport verdict
            // fix1456 and the manager's HB-992 addendum 7.
            // A 515 restart inside its burst cap still
            // resets there, exactly as HB-1053 addendum 2
            // prescribed for the open-time reset.
            // HB-1026 addendum 3: a pair-device iq that arrived
            // in the early-frame window is answered now that
            // sends are legal — before the QR chain starts, so
            // the server sees the result ahead of any challenge.
            this.flushPendingPairDeviceIq();
            // HB-898 addendum 4: the flush sends — a close
            // landing inside it detaches the transport
            // exactly as one inside the transition does,
            // so the attachment is re-validated once more
            // before 'open' is announced.
            this.assertTransportAttached(transport);
            this.events.emit('connection', { state: 'open' });
            // HB-898 addendum 5: the open emit can equally
            // carry a transport close — the close path moved
            // the machine to recovering (charging the drop
            // itself), yet this block armed the keepalive
            // and resolved connect() over a session already
            // recovering. Re-validate the attachment the
            // handshake ran on before holding the session;
            // the throw takes the catch below, which refuses
            // the connect verdict while recovery proceeds.
            this.assertTransportAttached(transport);
            // HB-690 addendum 6: the open emit is synchronous —
            // a listener calling end() on it started teardown
            // (ended=true, isOpen=false in performEnd), and
            // this block then armed the keepalive and resolved
            // connect() on a closing client. Re-check ended
            // before holding the session.
            if (this.ended) {
                throw new errors_js_1.SessionError('client-closed', 'the client was closed while the connection was opening', {
                    state: this.machine.state
                });
            }
            // HB-1023: the session is open — start holding it with
            // the iq ping keepalive (registered and pairing states
            // alike; both die idle without it).
            this.startKeepAlive();
            // HB-1026: refs may have arrived as early frames before
            // the awaiting state was entered; start the chain now.
            this.maybeStartQrChain();
            // HB-1035 addendum 22: handshake completion alone no
            // longer launches post-login housekeeping — the
            // recorded healthy flow triggers it from the server
            // success stanza and sends nothing before success.
            // A success that already landed as an early frame
            // launches here; otherwise handleServerSuccess
            // launches when the stanza arrives, and a success
            // that never arrives leaves no orphan queries.
            // HB-898 addendum 4: the success gate names a
            // live transport — after a detach both sides
            // are undefined and the bare equality passed
            // vacuously, launching housekeeping on a dead
            // session.
            if (this.machine.state === 'registered' && this.transport !== undefined && this.successForTransport === this.transport) {
                this.onRegistered();
            }
        }
        catch (err) {
            // HB-1053 addendum 3: capture the server verdict
            // before cleanup clears it — a terminal code that
            // landed pre-open must drive the machine to
            // failed below, not burn the budget over five
            // futile reconnect cycles.
            const attemptServerClose = this.pendingServerClose;
            this.cleanupFailedAttempt();
            let exhausted = false;
            if (!this.ended &&
                (this.machine.state === 'connecting' ||
                    this.machine.state === 'handshake' ||
                    this.machine.state === 'registered' ||
                    // HB-898 addendum 5: a synchronous close
                    // inside the handshake-done emit lands
                    // here in an awaiting state — the
                    // wasOpen gate in onTransportClosed
                    // skipped transport-lost for a session
                    // that never opened, so this catch is
                    // the only charge the pre-open drop
                    // will ever take. Without the awaiting
                    // arms a peer dropping every pre-open
                    // session looped forever, never failed.
                    this.machine.state === 'awaiting-scan' ||
                    this.machine.state === 'awaiting-code')) {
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
                    // HB-1053 addendum 3: a terminal server
                    // verdict (401/403/411/440) that landed
                    // before the session opened takes the same
                    // direct failed path as a post-open one —
                    // the wasOpen gate in onTransportClosed
                    // used to skip it and the budget burned
                    // over five cycles replaying the refusal.
                    if (attemptServerClose !== undefined && TERMINAL_SERVER_CLOSE_CODES.has(attemptServerClose.code)) {
                        this.transition('attempt-failed');
                        if (this.machine.can('attempts-exhausted')) {
                            this.transition('attempts-exhausted');
                        }
                        exhausted = this.machine.state === 'failed';
                        // HB-1053 addendum 1: a 515 that landed
                        // before the session opened is a restart
                        // request, not a failed attempt — move to
                        // recovering along the transport-lost edge
                        // (which never charges from connecting or
                        // handshake) instead of attempt-failed.
                        // Addendum 2: only within the burst cap.
                    }
                    else if (this.serverRestartRequired && this.restart515Burst <= MAX_RESTART_515_BURST && this.machine.can('transport-lost')) {
                        exhausted = this.transition('transport-lost', false).attemptsExhausted;
                    }
                    else {
                        // transition() drives the machine on to failed itself
                        // when this failure spends the attempt budget.
                        exhausted = this.transition('attempt-failed').attemptsExhausted;
                    }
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
            else if (isSessionErrorValue(err) && err.code === 'session/attempts-exhausted') {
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
                this.settleReconnectBackoffReset(this.serverRestartRequired ? 515 : undefined);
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
        // fix2582 (HB-1015 addendum 169): lawful credentials
        // inside a Promise carrying a definitive field were
        // loaded and the attempt ran — withStoreTimeout's
        // adoption judges only the settled answer. The
        // container takes the error-only record's
        // creds-load-failed verdict before adoption, settled
        // first so its rejection cannot orphan.
        const stored = await this.withStoreTimeout('load', () => {
            const answer = this.credsStore.load();
            if (hasDefinitiveAnswerFields(answer)) {
                (0, thenable_js_1.settleThenable)(answer);
                throw new errors_js_1.SessionError('creds-load-failed', 'the credential store answered no credentials on load');
            }
            return answer;
        });
        // HB-1015 addendum 72 (fix1913): a false/null answer
        // is not an absent registration — minting a fresh
        // identity over it paired anew over a healthy stored
        // account. It takes the load-failure verdict; only
        // undefined is absent. Addendum 92 (fix2009): every
        // non-object answer is the same load failure — a
        // falsy primitive used to fall into the absent
        // branch and mint over the stored account.
        if (!isVoidOrObjectAck(stored)) {
            throw new errors_js_1.SessionError('creds-load-failed', 'the credential store answered no credentials on load');
        }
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
            // HB-609 addendum 92: the fresh mint takes the
            // identity-seed domain [1, 16383] — a 0 (1/16384
            // of fresh installs) passed the creds boundary
            // and then wedged seeding with corrupt-identity
            // before pairing could start.
            registrationId: mintRegistrationId(),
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
        // HB-609 addendum 92: a stored registrationId of 0
        // (host-written or pre-fix mint) heals by re-mint
        // before seeding, the bootstrap-store treatment —
        // the seed boundary refuses 0 as corrupt-identity,
        // so leaving it wedged every load. The healed set
        // persists best-effort; a failed save still seeds
        // with the healed id and the next save carries it.
        if (creds.registrationId === 0) {
            creds.registrationId = mintRegistrationId();
            try {
                await this.saveCredsBounded((0, creds_js_1.snapshotCredentials)(creds));
            }
            catch {
                // Best-effort: the healed id stands in memory.
            }
        }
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
        // fix2583 (HB-1015 addendum 170): a lawful window
        // snapshot inside a Promise carrying a definitive
        // field was restored and the attempt ran — the same
        // container judgement as the creds load above, with
        // the error-only record's creds-load-failed verdict.
        const snapshot = await this.withStoreTimeout('loadPairingWindow', () => {
            const answer = loadPairingWindow.call(store);
            if (hasDefinitiveAnswerFields(answer)) {
                (0, thenable_js_1.settleThenable)(answer);
                throw new errors_js_1.SessionError('creds-load-failed', 'the credential store answered no pairing window on load');
            }
            return answer;
        });
        // HB-1015 addendum 73 (fix1914): a false/null answer
        // is not an absent attempt window — skipping the
        // restore refunded the full pairing budget after a
        // restart. It takes the load-failure verdict; only
        // undefined is absent. Addendum 98 (fix2019): every
        // non-object answer is the same load failure — a
        // falsy primitive used to skip the restore and
        // refund the budget.
        if (!isVoidOrObjectAck(snapshot)) {
            throw new errors_js_1.SessionError('creds-load-failed', 'the credential store answered no pairing window on load');
        }
        if (snapshot) {
            this.machine.restoreAttemptWindow(snapshot);
        }
    }
    /**
     * HB-948 addendum 4: issue one underlying store save on the
     * per-store chain. Every save takes the next sequence on
     * the store's shared state; the chain advances when the
     * write settles or its link hits the store budget (the
     * HB-732 shape, so one never-settling write cannot park
     * every later save). A landing whose sequence is older
     * than the newest landing regressed the store — the
     * newest issued snapshot is re-persisted, whoever issued
     * it, so an ended client's orphan landing cannot leave
     * the store behind its successor.
     */
    issueStoreSave(snapshot) {
        const state = storeSaveStateOf(this.credsStoreIdentity);
        // fix1358: a state object minted by the other module
        // copy may predate the cap fields — normalise before
        // reading them.
        if (typeof state.pendingSaves !== 'number' || !Number.isFinite(state.pendingSaves) || state.pendingSaves < 0) {
            state.pendingSaves = 0;
        }
        state.latestSeq += 1;
        const seq = state.latestSeq;
        state.latestSnapshot = snapshot;
        // fix1358 (HB-1059 addendum 10): past the pending
        // cap the save coalesces — the newest snapshot is
        // already recorded above, so one flush write when a
        // slot frees persists everything the batch carried.
        // Every save used to take its own chain node behind
        // a never-settling store write: 600 saves retained
        // 600 unsettled writes, snapshots and chain links.
        if (state.pendingSaves >= MAX_PENDING_STORE_SAVES) {
            if (state.batch === undefined) {
                let resolveBatch = () => { };
                let rejectBatch = () => { };
                const promise = new Promise((resolve, reject) => {
                    resolveBatch = resolve;
                    rejectBatch = reject;
                });
                // The batch settles through its callers' own
                // races; this guard only keeps a dropped
                // batch promise from surfacing as an orphan
                // rejection.
                void promise.catch(() => { });
                state.batch = { coveredSeq: seq, flushing: false, promise, resolve: resolveBatch, reject: rejectBatch };
            }
            else {
                state.batch.coveredSeq = seq;
            }
            return state.batch.promise;
        }
        return this.startStoreSaveWrite(state, seq, snapshot);
    }
    /**
     * One credential-store save with its ack judged
     * (HB-1015 addendum 61, fix1890): a false/null answer is
     * the store's definitive "not written" verdict — the write
     * used to count as landed (landedSeq advanced, pairing
     * promoted to registered) over credentials a restart would
     * lose. It rejects like a throw, so no landing is noted;
     * a void ack stays lawful. Addendum 90 (fix1999): the
     * contract is Promise<void>, so void is the ONLY lawful
     * ack — every other answer rejects the same way.
     */
    async storeSaveAcked(stored) {
        const ack = await this.hostCall(() => this.credsStore.save(stored), 'creds-save-failed', 'the credential store failed to save');
        if (ack !== undefined) {
            throw new errors_js_1.SessionError('creds-save-failed', 'the credential store refused to save');
        }
    }
    /** Start one underlying store write on the chain and account it against the pending cap (fix1358). */
    startStoreSaveWrite(state, seq, snapshot) {
        state.pendingSaves = (state.pendingSaves ?? 0) + 1;
        // HB-948 addendum 6: the store receives its own copy —
        // the canonical latestSnapshot never leaves this
        // client, so a host store retaining (and later
        // mutating) its save argument cannot rewrite the
        // snapshot the regression repair re-persists.
        const stored = (0, creds_js_1.snapshotCredentials)(snapshot);
        const underlying = state.chain.then(() => this.storeSaveAcked(stored));
        this.advanceStoreSaveChain(state, underlying);
        underlying.then(() => {
            state.pendingSaves = Math.max(0, (state.pendingSaves ?? 1) - 1);
            this.noteStoreSaveLanded(state, seq, snapshot);
            this.settleStoreSaveBatch(state, seq);
            this.maybeFlushStoreSaveBatch(state);
        }, () => {
            state.pendingSaves = Math.max(0, (state.pendingSaves ?? 1) - 1);
            // A rejected save lands nothing; its caller
            // surfaces the failure through its own race.
            // A coalesced batch still gets its flush
            // attempt below — the newest snapshot was
            // never tried by this write.
            this.maybeFlushStoreSaveBatch(state);
        });
        return underlying;
    }
    /** A landed write at or past the batch's covered sequence persists everything the batch carried (snapshots are full credential sets, so a newer landing supersedes the batch's). */
    settleStoreSaveBatch(state, landedSeq) {
        const batch = state.batch;
        if (batch === undefined || batch.flushing || landedSeq < batch.coveredSeq) {
            return;
        }
        state.batch = undefined;
        batch.resolve();
    }
    /** Flush a coalesced batch with the newest snapshot once a pending slot frees (fix1358). */
    maybeFlushStoreSaveBatch(state) {
        const batch = state.batch;
        if (batch === undefined || batch.flushing || (state.pendingSaves ?? 0) >= MAX_PENDING_STORE_SAVES) {
            return;
        }
        const snapshot = state.latestSnapshot;
        if (snapshot === undefined) {
            state.batch = undefined;
            batch.resolve();
            return;
        }
        const flushSeq = state.latestSeq;
        batch.flushing = true;
        const write = this.startStoreSaveWrite(state, flushSeq, snapshot);
        write.then(() => {
            const current = state.batch;
            if (current === undefined) {
                return;
            }
            current.flushing = false;
            if (current.coveredSeq <= flushSeq) {
                state.batch = undefined;
                current.resolve();
            }
            else {
                this.maybeFlushStoreSaveBatch(state);
            }
        }, (err) => {
            const current = state.batch;
            if (current === undefined) {
                return;
            }
            current.flushing = false;
            if (current.coveredSeq <= flushSeq) {
                state.batch = undefined;
                current.reject(err);
            }
            else {
                this.maybeFlushStoreSaveBatch(state);
            }
        });
    }
    advanceStoreSaveChain(state, underlying) {
        let chainTimer;
        const chainBound = new Promise((resolve) => {
            chainTimer = setTimeout(resolve, this.credsLoadTimeoutMs);
            chainTimer.unref?.();
        });
        state.chain = Promise.race([
            underlying.catch(() => {
                // The chain only serializes; a failed save
                // surfaces to its own caller, never here.
            }),
            chainBound
        ]).then(() => {
            if (chainTimer !== undefined) {
                clearTimeout(chainTimer);
            }
        });
    }
    noteStoreSaveLanded(state, seq, snapshot) {
        if (seq >= state.landedSeq) {
            state.landedSeq = seq;
            return;
        }
        // The store just regressed to this older snapshot. If
        // the newest issued snapshot carries the same content,
        // nothing diverged; otherwise re-persist it. The
        // repair takes the newest sequence, so its own
        // landing settles the regression instead of chaining.
        const latest = state.latestSnapshot;
        if (latest === undefined || (0, creds_js_1.sameCredentialsSnapshot)(latest, snapshot)) {
            return;
        }
        const repairSeq = state.latestSeq;
        // fix1358: the repair write counts against the same
        // pending cap, and its landing can settle a
        // coalesced batch it covers.
        state.pendingSaves = (state.pendingSaves ?? 0) + 1;
        const repair = state.chain.then(() => this.storeSaveAcked((0, creds_js_1.snapshotCredentials)(latest)));
        this.advanceStoreSaveChain(state, repair);
        this.credsSavesInFlight.add(repair);
        repair.then(() => {
            state.pendingSaves = Math.max(0, (state.pendingSaves ?? 1) - 1);
            this.credsSavesInFlight.delete(repair);
            this.noteStoreSaveLanded(state, repairSeq, latest);
            this.settleStoreSaveBatch(state, repairSeq);
            this.maybeFlushStoreSaveBatch(state);
        }, () => {
            state.pendingSaves = Math.max(0, (state.pendingSaves ?? 1) - 1);
            this.credsSavesInFlight.delete(repair);
            // Best-effort repair: a failed repair leaves
            // the divergence to the next save.
            this.maybeFlushStoreSaveBatch(state);
        });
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
    async saveCredsBounded(creds, lateHooks) {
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
        // HB-732 addendum 2 + HB-948 addendum 4: the underlying
        // save starts only after the previous save's write has
        // settled (or its chain link has hit the store budget),
        // on a chain shared by every client writing to this
        // store object — a slow first save can no longer land
        // after a newer snapshot (its own client's or a
        // successor's) and regress the store. The timeout race
        // below is unchanged: it bounds the CALLER's wait from
        // the moment the save is issued, not the write's
        // landing, and a late landing is handled by the HB-924
        // repair below plus the store-chain regression repair.
        const underlying = this.issueStoreSave(snapshot);
        this.credsSavesInFlight.add(underlying);
        let timedOut = false;
        underlying.then(() => {
            this.credsSavesInFlight.delete(underlying);
            if (timedOut) {
                this.repairStoreAfterLateSave(snapshot);
                lateHooks?.onLateSuccess?.();
            }
        }, () => {
            this.credsSavesInFlight.delete(underlying);
            // A rejected save lands nothing; the race below
            // surfaces the failure to this save's caller. When
            // the race already timed out, the caller kept the
            // update live on an unknown outcome — the late
            // rejection is the real failure verdict.
            if (timedOut) {
                lateHooks?.onLateFailure?.();
            }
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
                    // HB-496 addendum 1: ref'd until the race
                    // settles (cleared in the finally below) —
                    // this timer is the only thing that can
                    // settle a save against a wedged store.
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
     * when the client has ended (a successor owns the store) and
     * when the late snapshot already carries the live content in
     * full. HB-924 addendum 2: the comparison is full snapshot
     * equality, not identity alone — a late snapshot differing
     * only in a session-sync mark still regressed the store. The
     * equality itself bounds the repair chain (a repair landing
     * identical to live draws no further repair), so no
     * already-repaired reference guard stands in front of a
     * second, distinct late landing.
     */
    repairStoreAfterLateSave(lateSnapshot) {
        if (this.ended) {
            return;
        }
        const live = this.currentCreds;
        if (live === undefined || (0, creds_js_1.sameCredentialsSnapshot)(live, lateSnapshot)) {
            return;
        }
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
            if (isKernelError(err)) {
                throw err;
            }
            throw new errors_js_1.SessionError('subscribe-failed', `the transport threw while subscribing to its events: ${safeErrorMessage(err)}`);
        }
    }
    async hostCall(call, code, what) {
        let pending;
        try {
            pending = call();
        }
        catch (err) {
            if (isKernelError(err)) {
                throw err;
            }
            throw new errors_js_1.SessionError(code, `${what}: ${safeErrorMessage(err)}`);
        }
        // HB-676 addendum 139: returning the host result from
        // this async method assimilated a foreign thenable
        // natively and discarded whatever its then() handed
        // back — a thenable whose operation succeeds but
        // whose then() returns a rejected promise orphaned
        // that rejection (proven on the store.load and
        // transport.connect paths). Adopt the result like
        // every sibling boundary: the adopted promise settles
        // exactly as the host result does, and the then()
        // return is settled instead of orphaned.
        return (0, thenable_js_1.adoptThenable)(pending);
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
                // HB-676 addendum 139: adopt the incoming
                // promise before the race — Promise.race
                // assimilates a foreign thenable natively and
                // discards its then() return, orphaning a
                // rejection the host result itself never
                // carries. Callers pass host-port results
                // here (boundPreKeyUpload's promise above
                // all), so the race adopts like hostCall.
                (0, thenable_js_1.adoptThenable)(promise),
                new Promise((_resolve, reject) => {
                    timer = setTimeout(() => reject(error), timeoutMs);
                    // HB-496 addendum 1: ref'd until settle —
                    // the bound is what settles the caller's
                    // promise against a wedged port.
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
                    // HB-496 addendum 1: ref'd until settle —
                    // unref'd, a plain host script awaiting
                    // connect() over a wedged store exited
                    // silently with no verdict at all.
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
        // HB-949 addendum 2: every issued write takes the next
        // sequence on the store's shared window state, so a
        // write abandoned by its bound can be told apart from
        // the newest landing when it settles late.
        const windowState = storeWindowStateOf(this.credsStoreIdentity);
        windowState.latestSeq += 1;
        const seq = windowState.latestSeq;
        windowState.latest = snapshot;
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
        const write = this.pairingWindowWriteChain.then(() => this.runPairingWindowWrite(savePairingWindow, store, snapshot, seq));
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
     * the chain at the bound: the wedged write is abandoned and
     * the next write proceeds. The timer is owned here and always
     * cleared; the losing store promise keeps the race's handlers,
     * so a late settlement can never surface as an orphan rejection.
     * HB-949 addendum 2: an abandoned write is NOT "just a stale
     * window write" when it lands — a stale {0,0} reset refunds
     * the spent budget, and a stale spent count cancels a reset.
     * Its landing is sequenced against the store's window
     * state: a landing older than the newest landing re-persists
     * the newest issued window, whoever issued it.
     */
    async runPairingWindowWrite(savePairingWindow, store, snapshot, seq) {
        let timer;
        // HB-1015 addendum 78 (fix1933): a false/null ack is
        // the store's definitive "window not persisted"
        // verdict — it used to count as landed exactly like
        // void, advancing landedSeq and even drawing the
        // repair re-persist, while a throw landed nothing.
        // It takes the throw path; void/object stays lawful.
        // Addendum 91 (fix2000): a primitive or array ack is
        // the same refusal, not a landing.
        const storeWrite = Promise.resolve()
            .then(() => savePairingWindow.call(store, snapshot))
            .then((ack) => {
            if (!isVoidOrObjectAck(ack)) {
                throw new errors_js_1.SessionError('creds-save-failed', 'the credential store refused to persist the pairing window', {
                    operation: 'savePairingWindow'
                });
            }
        });
        storeWrite.then(() => {
            this.noteWindowWriteLanded(savePairingWindow, store, snapshot, seq);
        }, () => {
            // A rejected write lands nothing; the race
            // below surfaces it to the chain's catch.
        });
        try {
            await Promise.race([
                storeWrite,
                new Promise((_resolve, reject) => {
                    timer = setTimeout(() => {
                        reject(new errors_js_1.SessionError('creds-save-timeout', `the credential store did not answer "savePairingWindow" within ${this.credsLoadTimeoutMs}ms`, { operation: 'savePairingWindow', timeoutMs: this.credsLoadTimeoutMs }));
                    }, this.credsLoadTimeoutMs);
                    // HB-496 addendum 1: ref'd until settle,
                    // like every store race above.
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
     * HB-949 addendum 2: sequence one window landing against
     * the store's shared window state. A landing older than
     * the newest landing regressed the stored budget — the
     * newest issued window is re-persisted on the write
     * chain, taking the newest sequence so its own landing
     * settles the regression.
     */
    noteWindowWriteLanded(savePairingWindow, store, snapshot, seq) {
        const windowState = storeWindowStateOf(this.credsStoreIdentity);
        if (seq >= windowState.landedSeq) {
            windowState.landedSeq = seq;
            return;
        }
        const latest = windowState.latest;
        if (latest === undefined || (latest.attempts === snapshot.attempts && latest.windowStartedAt === snapshot.windowStartedAt)) {
            return;
        }
        const repairSeq = windowState.latestSeq;
        const write = this.pairingWindowWriteChain.then(() => this.runPairingWindowWrite(savePairingWindow, store, latest, repairSeq));
        this.pairingWindowWriteChain = write.catch(() => {
            // Best-effort repair: a failed repair leaves the
            // divergence to the next window write.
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
            if (isSessionErrorValue(err) && err.code === 'session/attempts-exhausted') {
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
            // HB-872 addendum 1: a timed-out resolution degrades
            // to the resolver's remembered floor, not the
            // bundled one — advertising below a version this
            // client already resolved is a self-inflicted
            // downgrade the server may refuse as too old.
            const floor = this.versionResolver.lastKnown();
            return {
                ...this.payloadOptions,
                appVersion: {
                    primary: floor[0] ?? wa_version_js_1.BUNDLED_WA_VERSION[0] ?? 0,
                    secondary: floor[1] ?? wa_version_js_1.BUNDLED_WA_VERSION[1] ?? 0,
                    tertiary: floor[2] ?? wa_version_js_1.BUNDLED_WA_VERSION[2] ?? 0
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
        // HB-1040: a provisional pairing-code `me` is not a
        // registration — the composer treats marker-carrying creds
        // as unregistered, so the handshake must build the
        // registration material for them too, or an in-process
        // reconnect during a pending pairing-code pairing would
        // compose a registration payload with no material behind
        // it (and, before the composer fix, silently sent login).
        if (!creds.me || (0, pairing_code_js_1.hasProvisionalPairingMarkers)(creds)) {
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
            // HB-895 addendum 10: an async rejection from the
            // provider is normalized to prekey-bundle-failed
            // exactly like its synchronous throw (hostCall) —
            // the race alone forwarded it raw out of connect().
            let bundle;
            try {
                bundle = await this.raceWithBound(this.hostCall(() => {
                    const answer = this.signal.ownPreKeyBundle({ oneTimeCount: 0 });
                    // fix2598 (HB-895 addendum 13): a lawful
                    // bundle inside a Promise carrying a
                    // definitive field bound the registration
                    // payload — snapshotOwnPreKeyBundle judges
                    // only the settled bundle. The container
                    // takes the error-only bundle's
                    // prekey-bundle-failed verdict before
                    // adoption, settled first so its
                    // rejection cannot orphan.
                    if (hasDefinitiveAnswerFields(answer)) {
                        (0, thenable_js_1.settleThenable)(answer);
                        throw new errors_js_1.SessionError('prekey-bundle-failed', 'the signal provider resolved "ownPreKeyBundle" with a definitive refusal record');
                    }
                    return answer;
                }, 'prekey-bundle-failed', 'the signal provider failed to answer "ownPreKeyBundle"'), this.connectTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS, new errors_js_1.SessionError('prekey-bundle-timeout', `the signal provider did not answer "ownPreKeyBundle" within ${this.connectTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS}ms`));
            }
            catch (err) {
                if (isKernelError(err)) {
                    throw err;
                }
                throw new errors_js_1.SessionError('prekey-bundle-failed', `the signal provider failed to answer "ownPreKeyBundle": ${safeErrorMessage(err)}`);
            }
            // HB-895 add. 5: hostCall + the race only guard how the
            // provider call ENDS (sync throw / timeout) — a provider
            // that RESOLVES with a malformed bundle passed both and
            // the deref below threw a raw TypeError out of
            // runHandshake. Validate the resolved shape before use.
            const snapshot = snapshotOwnPreKeyBundle(bundle);
            registration = {
                signedPreKey: {
                    keyId: snapshot.signedPreKey.keyId,
                    publicKey: snapshot.signedPreKey.keyPair.publicKey,
                    signature: snapshot.signedPreKey.signature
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
        // A fresh cipher starts a fresh receive sequence: no
        // gap stanza buffered under a previous cipher may
        // drain into this session (HB-899 add. 2).
        this.resetGapBuffer();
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
        // HB-535 addendum 1: frames the early queue refused
        // never reached decrypt, so the cipher's receive
        // counter no longer matches the peer's send counter
        // — opening here would announce a session whose
        // next live frame fails authentication. The overflow
        // fails the handshake like a frame that failed
        // decrypt; the queue cap itself stays.
        if (this.earlyFramesDropped > 0) {
            throw new errors_js_1.SessionError('handshake-frame-overflow', `the peer pipelined ${this.earlyFramesDropped} encrypted frames past the early-frame queue during the handshake; the transport cipher is desynchronized`, { dropped: this.earlyFramesDropped, fatal: true });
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
        let sendResult;
        try {
            sendResult = transport.send(frame);
        }
        catch (err) {
            if (isKernelError(err)) {
                throw err;
            }
            throw new errors_js_1.SessionError('handshake-send-failed', `the transport threw while sending a handshake frame: ${safeErrorMessage(err)}`);
        }
        // HB-891 addendum 9: an async host send's result
        // used to be discarded here too — a handshake
        // flight failing asynchronously left the attempt
        // waiting out its full handshake timeout (or
        // opening over a flight that never left) with
        // the rejection orphaned. Adopt it: a rejection
        // fails the frame waiter at once (the waiter
        // arms synchronously after this call, before any
        // adoption callback can run) and closes the
        // transport so the attempt fails through the
        // close path even when no waiter is armed.
        // HB-676 addendum 168 (fix1846): a false/null ack
        // refused the handshake flight — it takes the throw
        // path instead of waiting out the handshake timeout
        // over a flight that never left. Addendum 214
        // (fix2003): a primitive or array ack refused it too.
        if (isRefusedSyncAck(sendResult)) {
            throw new errors_js_1.SessionError('handshake-send-failed', 'the transport refused a handshake frame');
        }
        if (sendResult !== undefined) {
            void (0, thenable_js_1.adoptThenable)(sendResult).then((ack) => {
                if (isVoidOrObjectAck(ack)) {
                    return;
                }
                if (this.transport !== transport) {
                    return;
                }
                this.rejectFrameWaiter(new errors_js_1.SessionError('handshake-send-failed', 'the transport refused a handshake frame'));
                this.closeTransportQuietly(transport);
            }, (err) => {
                if (this.transport !== transport) {
                    return;
                }
                this.rejectFrameWaiter(isKernelError(err) ? err : new errors_js_1.SessionError('handshake-send-failed', `the transport failed while sending a handshake frame: ${safeErrorMessage(err)}`));
                this.closeTransportQuietly(transport);
            });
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
        // HB-813 addendum 3: the expired frame is dropped, so
        // the transport's stall signal disarms here — left
        // armed, its own partial-frame timer terminated the
        // socket a second time behind this close.
        this.syncPartialFrameSignal();
        // HB-813 addendum 3: only the first failure close is
        // issued (the HB-813 addendum 2 guard the decrypt
        // path already carried) — a chunk landing while this
        // close is in flight used to arm a second close().
        const closeAlreadyArmed = this.failureClose;
        this.failureClose = true;
        const transport = this.transport;
        if (transport && !closeAlreadyArmed) {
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
                // HB-676 addendum 75: settleThenable also settles
                // whatever then() returns, which Promise.resolve
                // assimilation discarded. Addendum 101: settle
                // directly, with no pre-read of `then` here —
                // the pre-read consumed a flipping getter's one
                // function answer and the helper's own read then
                // saw a non-thenable, so the hook's then() was
                // never called. The helper's single read is the
                // only read; plain results settle trivially.
                (0, thenable_js_1.settleThenable)(result);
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
        // HB-1035 addendum 62: a host transport that forwards
        // WebSocket control frames as data poisons the
        // reassembler — the pong bytes 8a 00 read as a frame
        // length prefix (0x8a008a with the next pong), the
        // declared size sits under the frame cap, and every
        // later frame is silently absorbed as partial bytes
        // (diag.25: ping result held, establishment close).
        // At a frame boundary, a chunk that is exactly one
        // WS control frame (FIN, opcode 8/9/10, short
        // payload, whole chunk) is transport noise, never
        // wire data: a legitimate chunk of that shape would
        // be the split header of a >=9 MB frame, which the
        // wire never carries. Drop it before the reassembler.
        if (this.reassembler.bufferedBytes === 0 && isWsControlFrameChunk(data)) {
            return;
        }
        let frames;
        try {
            frames = this.reassembler.push(data);
        }
        catch (err) {
            this.rejectFrameWaiter(isErrorValue(err) ? err : new errors_js_1.SessionError('frame-error', 'incoming framing failed'));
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
            // HB-813 addendum 3: only the first failure close
            // is issued — the reassembler resets above, so
            // every further garbage chunk throws again and
            // used to arm another close() (another listener
            // + force-timer on a real transport) while the
            // first close was still in flight. The decrypt
            // path has carried this guard since HB-813
            // addendum 2; the framing path takes it too.
            const closeAlreadyArmed = this.failureClose;
            this.failureClose = true;
            const transport = this.transport;
            if (transport && !closeAlreadyArmed) {
                this.closeTransportQuietly(transport);
            }
            return;
        }
        this.syncPartialFrameSignal();
        // HB-1023 addendum 1: liveness credit goes to data
        // that produced at least one complete frame — a peer
        // dripping zero-length headers (dropped by the
        // reassembler, no frame, no partial deadline) used to
        // refresh the keepalive clock forever and pin a
        // zombie session open. Partial bytes keep their
        // reassembler deadline instead.
        if (frames.length > 0) {
            this.lastInboundMonoAt = performance.now();
        }
        for (const frame of frames) {
            // HB-899 add. 2 (3.0.29 regression): re-check the
            // attachment per frame, not only at chunk entry —
            // a stanza handler routing an earlier frame of
            // this chunk can detach the transport (its close
            // path runs synchronously), and the remaining
            // frames belong to the dead transport's session
            // generation. Routing them on would feed a dead
            // generation's frames into whatever session
            // succeeds it.
            if (transport !== this.transport) {
                break;
            }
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
                else {
                    // HB-535 addendum 1: the queue cap stays,
                    // but a refused frame is never dropped
                    // silently — the transport cipher's
                    // receive counter only advances on
                    // decrypt, so every later frame would
                    // decrypt under the dropped frame's
                    // nonce and fail authentication. Count
                    // the drop; runHandshake fails the
                    // attempt on it.
                    this.earlyFramesDropped += 1;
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
    /** Returns true when the frame decrypted, decoded and was routed (or buffered behind a receive gap); false when it failed and the session is being torn down. */
    onEncryptedFrame(frame) {
        const cipher = this.cipher;
        if (!cipher) {
            return false;
        }
        let plaintext;
        try {
            plaintext = cipher.decrypt(frame);
        }
        catch {
            return this.handleDecryptFailure(cipher, frame);
        }
        let node;
        try {
            node = (0, index_js_1.decodeNode)(plaintext);
        }
        catch {
            return this.failEncryptedFrame();
        }
        this.routeNode(node);
        this.drainGapBuffer(cipher);
        return true;
    }
    /**
     * HB-899 add. 2 (3.0.29 regression): a post-open decrypt
     * failure is not always a broken session. Ghost data the
     * detached-transport guard refused still consumed a peer
     * send counter, so the next genuine frame authenticates
     * AHEAD of the receive counter; failure-closing here tore
     * down the live session and rejected its pending queries
     * over a frame the guard had correctly dropped. A frame
     * that authenticates inside the gap window is proven peer
     * output at that counter — buffer it in counter order and
     * route it once the missing counters arrive. A frame that
     * authenticates nowhere in the window is garbage and keeps
     * the HB-813 failure close. The handshake path stays
     * strict (HB-535 addendum 1): before the session opens a
     * counter gap fails the attempt, so the probe runs only
     * while the session is open.
     */
    handleDecryptFailure(cipher, frame) {
        if (this.isOpen && this.cipher === cipher) {
            const ahead = cipher.decryptAhead(frame, RECV_GAP_MAX_COUNTERS);
            if (ahead !== undefined) {
                let node;
                try {
                    node = (0, index_js_1.decodeNode)(ahead.plaintext);
                }
                catch {
                    // Authenticated at its counter but not a
                    // stanza: a broken session, not a gap.
                    return this.failEncryptedFrame();
                }
                if (this.bufferGapFrame(cipher, ahead.counter, node)) {
                    return true;
                }
            }
        }
        return this.failEncryptedFrame();
    }
    /**
     * Hold one gap-authenticated stanza until its counter is
     * reached. Answers false when the buffer cannot take it —
     * a duplicate counter (the same authenticated frame twice
     * is a replay) or a full buffer (the gap is not filling)
     * — and the caller failure-closes like any other broken
     * session.
     */
    bufferGapFrame(cipher, counter, node) {
        if (this.gapCipher !== cipher) {
            this.gapBuffer = [];
            this.gapCipher = cipher;
        }
        if (this.gapBuffer.length >= RECV_GAP_MAX_FRAMES) {
            return false;
        }
        if (this.gapBuffer.some((entry) => entry.counter === counter)) {
            return false;
        }
        this.gapBuffer.push({ counter, node });
        return true;
    }
    /**
     * Route buffered gap stanzas whose counter the receive
     * counter has now reached, in counter order. The cipher
     * identity is re-checked per stanza: routing one can run
     * a handler that detaches the transport, and a dead
     * generation's buffered stanzas must never route into
     * its successor session.
     */
    drainGapBuffer(cipher) {
        while (this.cipher === cipher && this.gapCipher === cipher) {
            const index = this.gapBuffer.findIndex((entry) => entry.counter === cipher.recvCounterValue());
            if (index < 0) {
                return;
            }
            const [entry] = this.gapBuffer.splice(index, 1);
            if (!entry) {
                return;
            }
            try {
                cipher.advanceRecvCounter();
            }
            catch {
                this.failEncryptedFrame();
                return;
            }
            this.routeNode(entry.node);
        }
    }
    /** Drop every buffered gap stanza: they belong to the cipher generation that authenticated them. */
    resetGapBuffer() {
        this.gapBuffer = [];
        this.gapCipher = undefined;
    }
    failEncryptedFrame() {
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
    /**
     * HB-1035 addendum 17: surface one stanza-handler failure
     * on the event channel with its structured code — the
     * receive loop's failures are observable, never swallowed.
     */
    reportHandlerFailure(tag, err) {
        this.events.emit('stanza-handler-error', {
            tag,
            code: isKernelError(err) ? err.code : 'session/handler-failed'
        });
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
        // HB-1035 addendum 40: async continuations below name
        // the tag through this local, never through `node` —
        // a callback referencing node.tag retains the whole
        // stanza for as long as the host roots the handler
        // promise behind it.
        const nodeTag = node.tag;
        const handlerSettlements = [];
        // HB-1035 addendum 37: the ack bound for THIS stanza
        // is the largest settle bound its settling handlers
        // declared, floored at ACK_SETTLE_BOUND_MS — a bounded
        // pipeline slower than the floor (the messages
        // receive pipeline) keeps its chance to decline
        // inside its own bound instead of being acked past.
        let ackBoundMs = ACK_SETTLE_BOUND_MS;
        // HB-1035 addendum 17: a handler that throws, rejects,
        // or answers ACK_DECLINED did not commit the stanza —
        // the ack is declined so the server redelivers, and
        // the failure is reported on 'stanza-handler-error'
        // instead of vanishing into a swallowed catch while
        // the stanza was acked as processed.
        let handlerDeclined = false;
        const handlers = this.nodeHandlers.get(node.tag);
        if (handlers) {
            for (const registration of [...handlers]) {
                try {
                    const result = registration.handler(node);
                    if (result === exports.ACK_DECLINED) {
                        handlerDeclined = true;
                    }
                    else if (result !== null && (typeof result === 'object' || typeof result === 'function')) {
                        // An async handler is legal for a void type;
                        // its rejection must not orphan (HB-676 add. 25).
                        // HB-676 addendum 75: adopt so a then()
                        // returning a rejected promise cannot
                        // orphan it either — assimilation
                        // discarded that return value.
                        // HB-676 addendum 101: adopt directly, with
                        // no pre-read of `then` — the pre-read
                        // consumed a flipping getter's one
                        // function answer and the helper's own
                        // read then saw a non-thenable, so the
                        // handler's then() was never called and
                        // the stanza was acked unprocessed. The
                        // helper's single read is the only read.
                        const settled = (0, thenable_js_1.adoptThenable)(result);
                        if (ackable) {
                            handlerSettlements.push(settled);
                            if (registration.settleBoundMs !== undefined) {
                                ackBoundMs = Math.max(ackBoundMs, registration.settleBoundMs);
                            }
                        }
                        else {
                            void settled.then(undefined, (err) => {
                                this.reportHandlerFailure(nodeTag, err);
                            });
                        }
                    }
                }
                catch (err) {
                    // A throwing stanza handler must not break
                    // the receive loop — and must not pass as a
                    // commit either (HB-1035 addendum 17).
                    handlerDeclined = true;
                    this.reportHandlerFailure(node.tag, err);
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
        // Addendum 8: a settlement resolving to ACK_DECLINED declines
        // the ack (the stanza was not committed — the server must
        // redeliver it); the bound still acks if no decline arrived
        // in time.
        if (ackable) {
            if (handlerSettlements.length === 0) {
                // HB-561 addendum 5 (fix1573): the
                // synchronous ack consults the
                // receipt-handoff mark like the async
                // bound below — a receipt that failed
                // to leave during a synchronous handler
                // was acked away here, sealing the loss
                // the mark exists to prevent. A handler
                // decline leaves the mark standing for
                // the redelivery's decision, exactly as
                // ackOnce's decline path does.
                if (!handlerDeclined && !this.consumeReceiptHandoffFailure(node)) {
                    this.sendStanzaAck(node);
                }
            }
            else {
                let acked = false;
                // HB-1035 addendum 24: a decline already known —
                // a synchronous throw or ACK_DECLINED from a
                // sibling handler, or an async settlement that
                // landed before the bound — cancels the bound
                // ack. ackOnce used to ignore handlerDeclined,
                // so the settle bound acked a stanza a handler
                // had already refused, and the server never
                // redelivered it.
                let declineKnown = handlerDeclined;
                // HB-1035 addendum 23: the ack is bound to the
                // session generation that received the stanza —
                // a timer surviving into a successor session
                // (teardown paths clear the registries, and
                // this is the belt behind them) must not ack
                // the dead session's stanza on the new cipher.
                const generation = this.sessionGeneration;
                let bound;
                let overflowEntry;
                // HB-1035 addendum 40: the stanza rides a
                // releasable holder, not the ackOnce closure
                // directly. The per-settlement callbacks and
                // the allSettled continuation reference ackOnce
                // until the handler promise settles — with a
                // host-rooted never-settling handler that
                // chain retained one whole stanza per ackable
                // stanza, unbounded, long after the ack went
                // out and the timer left its registry. The
                // holder empties at the ack decision, so what
                // the chain retains afterwards is an empty
                // closure, never the stanza.
                // HB-561 addendum 2: the decision also consults
                // the receipt-handoff record — a stanza whose
                // delivery receipt failed to leave is declined
                // here so the server redelivers and the
                // receipt retries, instead of the ack sealing
                // the loss.
                let ackNode = node;
                const stanzaId = typeof node.attrs?.id === 'string' && node.attrs.id.length > 0 ? node.attrs.id : undefined;
                // HB-561 addendum 3 (fix1249): the ack decision
                // derives the same (chat, participant, id) key
                // the receipt handoff recorded — the stanza's
                // `from` is the chat the receipt's `to` named.
                // A participant-less receipt mark (a receipt
                // that named no participant) is consumed as
                // the fallback key for the same chat+id.
                const stanzaChat = typeof node.attrs?.from === 'string' && node.attrs.from.length > 0 ? node.attrs.from : undefined;
                const stanzaParticipant = typeof node.attrs?.participant === 'string' && node.attrs.participant.length > 0 ? node.attrs.participant : undefined;
                // HB-561 addendum 4 (fix1288): the stanza's
                // participant_alt names the participant's
                // other address form — the form a canonical
                // recovery receipt may have recorded its
                // handoff mark under.
                const stanzaParticipantAlt = typeof node.attrs?.participant_alt === 'string' && node.attrs.participant_alt.length > 0 ? node.attrs.participant_alt : undefined;
                const ackOnce = () => {
                    if (acked) {
                        return;
                    }
                    acked = true;
                    const target = ackNode;
                    ackNode = undefined;
                    if (declineKnown || generation !== this.sessionGeneration || target === undefined) {
                        return;
                    }
                    // fix1288: consume the mark under every
                    // linked participant form (see
                    // consumeReceiptHandoffFailure) — the
                    // recovery receipt recorded it under
                    // the canonical form while this stanza
                    // arrived under the raw one, and keying
                    // on the raw form alone acked the lost
                    // receipt away.
                    if (this.consumeReceiptHandoffFailure(target)) {
                        return;
                    }
                    this.sendStanzaAck(target);
                };
                const cancelBound = () => {
                    if (bound !== undefined) {
                        clearTimeout(bound);
                        this.ackBoundTimers.delete(bound);
                        bound = undefined;
                    }
                    if (overflowEntry !== undefined) {
                        this.ackOverflowEntries.delete(overflowEntry);
                        overflowEntry = undefined;
                        if (this.ackOverflowEntries.size === 0 && this.ackOverflowTimer !== undefined) {
                            clearTimeout(this.ackOverflowTimer);
                            this.ackOverflowTimer = undefined;
                        }
                    }
                };
                // Each settlement is observed as it lands: a
                // decline known before the bound cancels the
                // bound at once instead of waiting for every
                // sibling to settle.
                for (const settlement of handlerSettlements) {
                    void settlement.then((value) => {
                        if (value === exports.ACK_DECLINED) {
                            declineKnown = true;
                            acked = true;
                            ackNode = undefined;
                            cancelBound();
                        }
                    }, (err) => {
                        declineKnown = true;
                        acked = true;
                        ackNode = undefined;
                        cancelBound();
                        this.reportHandlerFailure(nodeTag, err);
                    });
                }
                // HB-1035 addendum 12: the bound timer is
                // registered with its owner and removed on
                // settle, so end()/transport close clear every
                // armed timer instead of leaving it (and the
                // stanza closure) pending past the client.
                // Addendum 13: at the cap the stanza joins the
                // overflow deadline queue instead of losing
                // its bound — a handler that never settles
                // still acks at ACK_SETTLE_BOUND_MS, served by
                // the one shared overflow timer.
                // HB-1035 addendum 19: teardown may have begun
                // while the handlers above ran (a handler that
                // called end() itself) — performEnd already
                // cleared the registries, and arming now would
                // leave a live ack timer past end()'s
                // resolution. An ended client arms nothing;
                // the settlements below are still consumed so
                // no rejection orphans, and sendStanzaAck's own
                // ended guard keeps the ack off the wire.
                if (!this.ended) {
                    if (this.ackBoundTimers.size < MAX_ACK_BOUND_TIMERS) {
                        bound = setTimeout(() => {
                            if (bound !== undefined) {
                                this.ackBoundTimers.delete(bound);
                            }
                            ackOnce();
                        }, ackBoundMs);
                        bound.unref?.();
                        this.ackBoundTimers.add(bound);
                    }
                    else if (this.ackOverflowEntries.size < MAX_ACK_OVERFLOW_ENTRIES) {
                        overflowEntry = { deadline: performance.now() + ackBoundMs, ackOnce };
                        this.ackOverflowEntries.add(overflowEntry);
                        // HB-1035 addendum 41: always re-arm —
                        // the new entry may carry an earlier
                        // deadline than the standing timer's
                        // target, and arming only into an
                        // idle slot acked it at the older
                        // entry's deadline instead.
                        this.armAckOverflowTimer();
                    }
                    else {
                        // HB-1035 addendum 18: both registries
                        // are at their caps — ack immediately
                        // (the bound shortens to zero) instead
                        // of retaining one more stanza closure
                        // in an unbounded queue. The ack is
                        // never dropped; a later handler
                        // failure is still reported below.
                        ackOnce();
                    }
                }
                void Promise.allSettled(handlerSettlements).then((results) => {
                    cancelBound();
                    // HB-1035 addendum 17: a rejected handler
                    // settlement declines the ack exactly
                    // like an ACK_DECLINED resolution — the
                    // stanza was not committed. Failures are
                    // reported per settlement above (including
                    // one that settles after the bound already
                    // acked: the ack stands, the failure is
                    // still observable).
                    let declined = declineKnown;
                    for (const result of results) {
                        if (result.status === 'rejected' || result.value === exports.ACK_DECLINED) {
                            declined = true;
                        }
                    }
                    if (!declined) {
                        ackOnce();
                    }
                    else {
                        acked = true;
                        ackNode = undefined;
                    }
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
        this.sessionGeneration += 1;
        this.pendingPairDeviceIqIds = [];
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
        // HB-1053 addendum 3: a terminal verdict that lands
        // before the session opened is not consumed here —
        // the wasOpen gate below skips its handling, so the
        // record stays for doConnect's catch, which drives
        // the machine to failed instead of reconnecting
        // into the same refusal. The failed attempt's
        // cleanup clears it once the catch has read it.
        if (wasOpen || !(serverClose !== undefined && TERMINAL_SERVER_CLOSE_CODES.has(serverClose.code))) {
            this.pendingServerClose = undefined;
        }
        if (serverClose) {
            info = { unexpected: true, code: serverClose.code, reason: serverClose.reason };
        }
        // HB-1053 addendum 2: a close that is not a 515
        // breaks the restart burst — the next 515 starts a
        // fresh count.
        if (serverClose?.code !== 515) {
            this.restart515Burst = 0;
        }
        this.sendPoisoned = false;
        // HB-1035 addendum 12: ack bound timers belong to the
        // connection that just died — a reconnect must not
        // inherit timers acking stanzas of the dead session.
        this.clearAckBoundTimers();
        // HB-1035 addendum 11: the dirty-groups coalesce window
        // belongs to the connection that just died — the next
        // session's first groups mark fetches afresh.
        this.dirtyGroupsFetchedMonoAt = Number.NEGATIVE_INFINITY;
        // HB-1035 addendum 44: the in-flight/refetch
        // arms belong to the dead connection too.
        this.dirtyGroupsFetchInFlight = false;
        this.dirtyGroupsRefetchPending = false;
        // HB-1035 addendum 36: the communities window
        // belongs to the dead connection the same way.
        this.dirtyCommunitiesFetchedMonoAt = Number.NEGATIVE_INFINITY;
        this.dirtyCommunitiesFetchInFlight = false;
        this.dirtyCommunitiesRefetchPending = false;
        // HB-1035 addendum 14 (3.0.22): the account_sync
        // coalesce state belongs to the dead connection too —
        // the next session answers its first mark afresh
        // instead of coalescing it into a clean the dead
        // session may never have delivered.
        this.dirtyAccountSyncLatestMark = undefined;
        this.dirtyAccountSyncCleanedMark = undefined;
        this.dirtyAccountSyncCleanedMonoAt = Number.NEGATIVE_INFINITY;
        // HB-1035 addendum 14: the pre-open ib queue, the
        // announced presence name and any in-flight resync all
        // belong to the connection that just died — the next
        // session queues, announces and syncs afresh.
        this.preOpenIbQueue = [];
        this.preOpenIbBytes = 0;
        this.announcedPresenceName = undefined;
        this.appStateResyncGeneration += 1;
        // HB-1035 addendum 42: the key-request marks are
        // scoped once-per-id-per-session (addendum 26), so
        // they die with the session — a mark surviving the
        // reconnect suppressed the next session's fetch for
        // that id forever. Receipt-handoff failures are
        // session-scoped the same way (HB-561 addendum 2):
        // the dead session's ack decisions are already
        // generation-guarded, and its failure marks must not
        // decline the successor session's stanzas.
        this.appStateKeyRequested.clear();
        this.receiptHandoffFailed.clear();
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
            // HB-1004 addendum 228: guard the verdict read
            // itself — a throwing dispose getter used to
            // abort this close path raw, before the frame
            // waiter, the 'close' event, and the reconnect
            // scheduling below. An unreadable slot counts
            // as absent; the reading is taken once.
            // HB-676 addendum 199 (fix1944): the dispose ack
            // is judged here too — a refused ack retries
            // once instead of leaving the released transport
            // alive on its own timers. The slot is re-read
            // per attempt inside the retry helper's call.
            this.retryRefusedTeardown(() => {
                let dispose;
                try {
                    dispose = released.dispose;
                }
                catch {
                    return undefined;
                }
                if (typeof dispose !== 'function') {
                    return undefined;
                }
                const disposeFn = dispose;
                return disposeFn.call(released);
            });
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
                    // HB-1053 addendum 1: a 515 restart-required
                    // close reconnects without spending budget —
                    // within the burst cap (addendum 2); past it
                    // the restart charges like any drop.
                    this.transition('transport-lost', !(serverClose?.code === 515 && this.restart515Burst <= MAX_RESTART_515_BURST));
                }
                catch {
                    // state already moved; recovery scheduling below stands
                }
            }
            // HB-1053: a terminal server verdict (401/403/411/440)
            // revokes the session itself — reconnecting replays
            // the same refusal until the attempt budget burns
            // down through five futile cycles. Drive the machine
            // to `failed` at once through the attempts-exhausted
            // edge, with the revocation named as the cause, and
            // schedule nothing. Transient codes (408 timeout,
            // 5xx) keep the reconnect path below.
            const serverRevoked = serverClose !== undefined && TERMINAL_SERVER_CLOSE_CODES.has(serverClose.code);
            if (serverRevoked && this.machine.can('attempts-exhausted')) {
                try {
                    this.transition('attempts-exhausted');
                }
                catch {
                    // state already moved; the scheduling gate below reads it
                }
            }
            if (this.reconnectEnabled && this.machine.state !== 'failed') {
                this.events.emit('connection', { state: 'reconnecting' });
                this.settleReconnectBackoffReset(serverClose?.code);
                this.reconnectTimer.schedule();
            }
            else {
                this.events.emit('connection', {
                    state: 'closed',
                    reason: serverRevoked && serverClose !== undefined ? `server-revoked-${serverClose.code}` : (info.reason ?? 'transport closed')
                });
            }
        }
    }
    /**
     * Earn the reconnect backoff reset (production storm,
     * 2026-12-26): only a session that outlived the
     * stability floor — or a 515 restart inside its burst
     * cap, whose reconnect is server-requested — resets
     * the attempt count before the next schedule. A
     * short-lived session keeps its charge, so repeated
     * open-then-drop cycles escalate 1s, 2s, 4s … to the
     * cap instead of hammering at the base delay.
     */
    settleReconnectBackoffReset(closeCode) {
        const livedMs = this.sessionOpenedAt > 0 ? performance.now() - this.sessionOpenedAt : 0;
        // The stamp is consumed: a later attempt that never
        // opens must not re-earn this session's reset.
        this.sessionOpenedAt = 0;
        if (livedMs >= RESTART_515_STABLE_MS || (closeCode === 515 && this.restart515Burst < 2)) {
            this.reconnectTimer.reset();
        }
    }
    cleanupFailedAttempt() {
        this.isOpen = false;
        this.sessionGeneration += 1;
        this.pendingPairDeviceIqIds = [];
        // HB-1035 addendum 23: ack bound timers belong to the
        // failed attempt's session — this cleanup detaches the
        // transport before closing it, so onTransportClosed
        // never runs for it and its timer clear never happens.
        // Left armed, a timer fired its ack into the NEXT
        // session. Clear them here, like the close path does.
        this.clearAckBoundTimers();
        this.stopKeepAlive();
        this.stopQrChain();
        this.pendingServerClose = undefined;
        this.cipher = undefined;
        // HB-1035 addendum 14: a failed attempt's queued ib
        // stanzas and presence announcement die with it, and a
        // resync still settling against the dead attempt must
        // not persist into the next one.
        this.preOpenIbQueue = [];
        this.preOpenIbBytes = 0;
        this.announcedPresenceName = undefined;
        this.appStateResyncGeneration += 1;
        // HB-1035 addendum 42 / HB-561 addendum 2: the
        // session-scoped marks die with the failed attempt,
        // like the close path clears them.
        this.appStateKeyRequested.clear();
        this.receiptHandoffFailed.clear();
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
        // HB-525 addendum 3: pending queries settle here too —
        // cleanup used to reject only sends, so a query
        // registered in the recovery save window hung until
        // its own timeout and settled query-timeout after the
        // next attempt had already registered.
        this.rejectAllPending(new errors_js_1.SessionError('transport-closed', 'the connection attempt failed with queries still pending'));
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
            // HB-1004 addendum 228: guard both verdict reads —
            // a throwing close/dispose getter used to abort
            // this cleanup raw inside doConnect's catch,
            // wedging the machine mid-attempt. An unreadable
            // slot counts as absent; each reading is taken
            // once and the call uses it.
            // HB-676 addendum 199 (fix1944): both teardown
            // acks are judged — a refused ack retries once
            // instead of leaving the failed attempt's
            // transport alive. The retry helper settles
            // whatever a foreign thenable returns (addendum
            // 85) and swallows throws like the guards it
            // replaces; each slot is re-read per attempt.
            this.retryRefusedTeardown(() => {
                let close;
                try {
                    close = transport.close;
                }
                catch {
                    return undefined;
                }
                if (typeof close !== 'function') {
                    return undefined;
                }
                const closeFn = close;
                return closeFn.call(transport);
            });
            this.retryRefusedTeardown(() => {
                let dispose;
                try {
                    dispose = transport.dispose;
                }
                catch {
                    return undefined;
                }
                if (typeof dispose !== 'function') {
                    return undefined;
                }
                const disposeFn = dispose;
                return disposeFn.call(transport);
            });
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
        // HB-899 add. 2 (3.0.29 regression): buffered gap
        // stanzas die with their transport generation — the
        // successor session starts from a fresh cipher and
        // must never route them.
        this.resetGapBuffer();
        // HB-750 addendum 3: the per-connection registration
        // announcement dies with its transport — the next
        // connection announces afresh.
        this.registeredForTransport = undefined;
        // HB-1035 addendum 22: the success witness is
        // per-connection too — a fresh transport must earn its
        // own success stanza before housekeeping may launch.
        this.successForTransport = undefined;
        for (const off of offs) {
            try {
                // HB-1004 addendum 228: the verdict on a
                // host-returned entry sits inside the same
                // guard as its call — nothing a stored
                // unsubscribe value does may abort teardown.
                if (typeof off !== 'function') {
                    continue;
                }
                // HB-676 addendum 51: an unsubscribe may answer
                // asynchronously; settle its result (and whatever
                // its then() returns) instead of discarding a
                // rejection as an orphan.
                (0, thenable_js_1.settleThenable)(off());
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
        for (const entry of pending) {
            try {
                // HB-676 addendum 160 (fix1588): a send whose
                // frame was already handed to the transport
                // takes the transport-closed verdict with
                // mayStillDeliver — the frame may have landed
                // before the close, and the bare verdict
                // invited a duplicating retry. A send still
                // queued behind the chain was never handed
                // off and keeps the unmarked verdict.
                if (entry.handedOff && isKernelError(error) && error.code === 'session/transport-closed') {
                    entry.reject(new errors_js_1.SessionError('transport-closed', error.message, {
                        ...(error.context ?? {}),
                        mayStillDeliver: true
                    }));
                }
                else {
                    entry.reject(error);
                }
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
/** HB-609 addendum 92: one registrationId domain everywhere — the identity seed's [1, 16383]. */
const mintRegistrationId = () => 1 + Math.floor(Math.random() * 16383);
/**
 * HB-750 addendum 3: two credential sets name the same
 * registration when the server-issued identity, the
 * registration id, and both public keys agree — the
 * fingerprint a session-bookkeeping snapshot preserves
 * while replacing the creds object.
 */
const sameRegistration = (live, issued) => {
    if (!live?.me || !issued.me || live.me.id !== issued.me.id || live.registrationId !== issued.registrationId) {
        return false;
    }
    const sameBytes = (a, b) => a.length === b.length && a.every((byte, index) => byte === b[index]);
    return sameBytes(live.identityKey.publicKey, issued.identityKey.publicKey) && sameBytes(live.noiseKey.publicKey, issued.noiseKey.publicKey);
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