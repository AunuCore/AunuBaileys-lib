"use strict";
// View-once download (D-1487-K) — LOCAL surface.
//
// Recorded facts this module implements (spec fragment
// spec/catalog-fragments/p2-runtime.md, entry K, written before this
// code; sourced from the recorded surface description):
// - downloadViewOnce(msg) returns { type, data, caption };
// - it works on the view-once message itself or on a reply to it;
// - it gives a clear error when the media key is gone.
//
// The download itself rides the tree's existing media surface
// (MediaService.downloadMedia) through an injected port — this
// module adds only the view-once extraction and validation:
// - the target is a stored message (the message itself, or the
//   quoted message the caller resolved from a reply);
// - the message must be marked view-once, either on its stored
//   envelope or on its media content, or the call is refused with
//   'runtime/not-view-once';
// - its media content must carry a mediaKey, or the call fails with
//   the recorded clear error 'runtime/view-once-key-missing';
// - its media content must carry a url or a directPath locator.
// - a marked message whose media slot is malformed (or absent)
//   fails with 'runtime/view-once-no-media', not
//   'runtime/not-view-once' (HB-632 add. 1): the message IS
//   view-once, it is the media that is missing.
Object.defineProperty(exports, "__esModule", { value: true });
exports.downloadViewOnce = exports.extractViewOnceFromRawMessage = exports.RecentMessageStore = exports.isSufficientStoredMessage = exports.hasUsableMediaCredentials = exports.ViewOnceDownloader = void 0;
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const thenable_js_1 = require("../kernel/thenable.js");
const media_js_1 = require("./media.js");
const message_proto_js_1 = require("./message-proto.js");
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`runtime/${code}`, message, context);
};
// fix2056 (HB-982 addendum 234): a rejected numeric option
// echoes capped at 512 in the error context — a megabyte
// string as the option value rode whole into the context
// the host logs. A numeric value still echoes as itself.
const echoNumericOption = (value) => typeof value === 'number' ? value : (0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(value), 512);
// HB-974 addendum 40: the epoch-ms domain the media clocks share.
const MAX_EPOCH_MS = 4_102_444_800_000;
// HB-1004 addenda 212/217/234/235/236: the shape probes
// themselves throw on a revoked proxy — a value that cannot
// answer its own shape is simply not that shape, so the
// caller's structured verdict speaks instead of the raw
// TypeError.
const isBytes = (value) => {
    try {
        return value instanceof Uint8Array;
    }
    catch {
        return false;
    }
};
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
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
// HB-1004 addenda 218/235 + HB-899 addendum 12: typeof answers
// 'function' for a revoked callable, yet every call throws — a
// dead port or unsubscribe handle must fail its verdict at
// construction/resolution, not at first use.
const isLiveCallable = (value) => {
    try {
        Object.getPrototypeOf(value);
        return true;
    }
    catch {
        return false;
    }
};
const isRecord = (value) => {
    // HB-1004 addendum 179: the shape probe itself is guarded —
    // Array.isArray on a revoked proxy throws, and an
    // unprobeable value names no record.
    try {
        return typeof value === 'object' && value !== null && !Array.isArray(value);
    }
    catch {
        return false;
    }
};
// fix2189 (HB-909 addendum 10): a record or bytes value
// carrying a definitive refusal field — acknowledged:false
// or a present, non-empty error/errors — states its own
// failure, so lawful credentials riding beside it must
// not be read as usable, sufficient, or downloadable. A
// throwing accessor is unreadable, hence refused, never a
// raw escape.
const hasDefinitiveRefusal = (value) => {
    try {
        // fix2346 (HB-631 addendum 38): a port function is a
        // record for this judgement too — a download,
        // getMessage, or clock function carrying the field
        // states its own failure exactly as bytes do.
        if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
            return false;
        }
        const record = value;
        if (record['acknowledged'] === false) {
            return true;
        }
        const error = record['error'];
        if (Boolean(error) && !(isArrayValue(error) && error.length === 0)) {
            return true;
        }
        const errors = record['errors'];
        return Boolean(errors) && !(isArrayValue(errors) && errors.length === 0);
    }
    catch {
        return true;
    }
};
// HB-1018 addendum 25: C0/DEL controls are not whitespace, so a
// trim check alone let them ride into stored identifiers.
const CONTROL_OR_SPACE = /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
// HB-1018 addendum 80: a caption is display text a host renders
// into terminals and logs — C0 controls (ESC above all), DEL,
// and C1 controls are escape injection there, not text. Tab
// and newline are ordinary caption whitespace and stay; CR
// rewrites terminal lines (log spoofing) and goes.
// HB-1018 addendum 88: bidi overrides and zero-width marks are
// the same spoofing class in rendered text — the sibling
// identity/mimetype gates already refuse those ranges, and the
// caption gate now does too. The length cap is the preview-text
// class bound (65.536): a caption past it is dropped whole,
// the download itself stands.
const CAPTION_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]/;
const MAX_CAPTION_LENGTH = 65_536;
/** Recovered messages accepted per placeholder-resend batch (HB-982 addendum 18), matching the recent store's default capacity. */
const MAX_PLACEHOLDER_RESEND_BATCH = 3000;
/** Longest raw-recovery `from` identity carried into a recovered message (HB-1018 addendum 89) — far past any real sender identity, far below the store's copy budget. */
const MAX_RAW_BASE_FROM_LENGTH = 1024;
// HB-1004 addendum 68: an own 'length'/'byteLength' property
// shadows the typed-array accessors, so a 1-byte key could claim
// 32 and count as usable credentials. The prototype getter
// reports the view's real length.
const typedArrayLengthGetter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'length')?.get;
const trueByteLength = (value) => {
    // HB-1004 addendum 144: the intrinsic getter throws on a
    // Proxy-wrapped view; report -1 so credential gates refuse
    // it instead of escaping raw.
    try {
        return typedArrayLengthGetter === undefined ? value.length : typedArrayLengthGetter.call(value);
    }
    catch {
        return -1;
    }
};
const pinIdentity = (message) => {
    let chatId;
    let id;
    try {
        chatId = isRecord(message) ? message.chatId : undefined;
        id = isRecord(message) ? message.id : undefined;
    }
    catch {
        return undefined;
    }
    // fix2055 (HB-982 addendum 233): an identity over the
    // store's caps (chat ≤256, id ≤1024) pins nothing — it
    // was handed whole to the re-fetch port and echoed whole
    // in the credential-failure contexts, though the store
    // itself refuses it. Same verdict as the raw base.
    return typeof chatId === 'string' && chatId.length <= 256 && typeof id === 'string' && id.length <= 1024 ? { chatId, id } : undefined;
};
const mediaCandidatesOfContent = (content, envelopeMarked = false) => {
    if (!isRecord(content)) {
        return [];
    }
    // HB-1004 addendum 26: snapshot each slot exactly once.
    // A content key whose value is not a usable record (undefined,
    // null, a primitive) is malformed peer/host data: skip it instead
    // of dereferencing it into a raw TypeError (HB-632 facet).
    // HB-1004 addendum 152: the slot reads are guarded — a
    // throwing image getter escaped raw from the public
    // download path. An unreadable slot is no candidate, like
    // a malformed one; the caller's no-media verdict follows.
    const readSlot = (key) => {
        try {
            return content[key];
        }
        catch {
            return undefined;
        }
    };
    // HB-1004 addendum 180: the mark and the credential snapshot
    // are pinned with the candidate — selection, the recovery
    // check, and the download all judge this one read.
    const candidateOf = (kind, record) => {
        const media = record;
        let marked = false;
        try {
            marked = media.viewOnce === true;
        }
        catch {
            marked = false;
        }
        const snapshot = snapshotMediaCredentials(media);
        // HB-1004 addendum 297: the envelope mark is
        // pinned with the candidate like the media mark
        // (addendum 180) — selection read it once, and
        // the marked verdict re-read it, so a flipping
        // viewOnce getter selected a candidate as
        // marked and then judged it unmarked.
        return kind === 'image'
            ? { kind, media, snapshot, marked, envelopeMarked }
            : { kind, media: media, snapshot, marked, envelopeMarked };
    };
    const candidates = [];
    const image = readSlot('image');
    if (isRecord(image)) {
        candidates.push(candidateOf('image', image));
    }
    const video = readSlot('video');
    if (isRecord(video)) {
        candidates.push(candidateOf('video', video));
    }
    return candidates;
};
/**
 * HB-633 addendum 9: the first media slot used to win
 * outright — an empty image slot shadowed a complete,
 * marked video behind it (the download then failed
 * key-missing), and a complete unmarked image shadowed a
 * marked video (not-view-once). Selection prefers the
 * first candidate that is both marked and credentialed,
 * then the first marked one; the first candidate overall
 * remains the fallback so the failure reporting below
 * still names the slot the message leads with.
 */
const mediaOfContent = (content, envelopeMarked = false) => {
    const candidates = mediaCandidatesOfContent(content, envelopeMarked);
    // HB-1004 addendum 180: the mark and the credential verdict
    // are the ones pinned with the candidate at construction —
    // selection never re-reads the media record.
    const marked = (candidate) => candidate.envelopeMarked || candidate.marked;
    return (candidates.find((candidate) => marked(candidate) && candidate.snapshot.usable) ??
        candidates.find((candidate) => marked(candidate)) ??
        candidates[0]);
};
/**
 * HB-1004 addendum 297: one selection read per message
 * per operation — the envelope mark is read exactly
 * once here and rides with the candidate, so selection,
 * the marked verdict, and the final no-media verdict
 * all judge the same pin.
 */
const mediaSelectionOf = (message) => {
    const envelopeMarked = isEnvelopeMarkedViewOnce(message);
    let content;
    try {
        content = isRecord(message) ? message.content : undefined;
    }
    catch {
        return { media: undefined, envelopeMarked };
    }
    return { media: mediaOfContent(content, envelopeMarked), envelopeMarked };
};
// HB-1004 addendum 166: the content read is guarded — the
// entry pin in downloadViewOnce is not reused here, so a
// content getter flipping to throw on this later read
// escaped raw from the public download path. An unreadable
// content names no media, and the caller's no-media verdict
// follows.
const mediaOf = (message) => mediaSelectionOf(message).media;
/** True when the content names a media slot at all, even a malformed one. */
const hasMediaSlotContent = (content) => {
    if (!isRecord(content)) {
        return false;
    }
    // HB-1004 addendum 166: the `in` probe is guarded — a
    // Proxy content whose has trap throws escaped raw. An
    // unprobeable content names no slot.
    try {
        return 'image' in content || 'video' in content;
    }
    catch {
        return false;
    }
};
const hasMediaSlot = (message) => {
    let content;
    try {
        content = isRecord(message) ? message.content : undefined;
    }
    catch {
        return false;
    }
    return hasMediaSlotContent(content);
};
const VIEW_ONCE_VERSIONS = ['v1', 'v2', 'v2ext'];
/**
 * True when the envelope itself carries a valid view-once version.
 * The envelope counts as marked only for an actual version value:
 * any other defined value (false, null, 0, '') is a host-supplied
 * non-mark, not a view-once mark (HB-632).
 */
/**
 * HB-1004 addendum 305: the envelope version pinned at
 * one guarded read. The eviction verdict and the stored
 * copy used to read the envelope separately, so a
 * flipping viewOnce getter answered 'v2' to the verdict
 * (usable — remember) and undefined to the copy, and
 * the unmarked copy overwrote the good remembered one.
 * One pin now feeds both judgements.
 */
const pinnedEnvelopeVersion = (message) => {
    // HB-1004 addendum 159: a non-enumerable or prototype
    // viewOnce accessor slips past the recent store's key
    // enumeration, so this read can still meet a throwing
    // getter — an unreadable envelope mark is no mark, the
    // same discipline the media-slot mark read already uses.
    let viewOnce;
    try {
        viewOnce = message.viewOnce;
    }
    catch {
        return undefined;
    }
    return VIEW_ONCE_VERSIONS.includes(viewOnce) ? viewOnce : undefined;
};
const isEnvelopeMarkedViewOnce = (message) => pinnedEnvelopeVersion(message) !== undefined;
const isMarkedViewOnce = (_message, found) => {
    // HB-1004 addendum 180: the media mark is the one pinned
    // with the candidate (guarded at construction, HB-1004
    // addendum 159) — never re-read here.
    // HB-1004 addendum 297: the envelope mark is pinned
    // the same way — this verdict used to re-read it, so
    // a flipping getter flipped the verdict after
    // selection had already relied on the first read.
    return found.envelopeMarked || found.marked;
};
/** fix2082 (HB-982 addendum 243): ceiling on one download-port result, mirroring the media download cap ceiling. */
const MAX_DOWNLOAD_RESULT_BYTES = 1024 * 1024 * 1024;
/** HB-1043 addendum 11: default bound on one host-port await on the view-once surface, the MediaService timeout class. */
const DEFAULT_PORT_TIMEOUT_MS = 120_000;
const MAX_PORT_TIMEOUT_MS = 2_147_483_647;
const sanitizePortTimeoutMs = (value) => {
    if (value === undefined) {
        return DEFAULT_PORT_TIMEOUT_MS;
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
        fail('view-once-invalid-options', 'ViewOnceDownloader portTimeoutMs must be a finite positive number of milliseconds');
    }
    return Math.max(1, Math.min(MAX_PORT_TIMEOUT_MS, Math.round(value)));
};
/**
 * HB-729 addendum 24: a typo'd option key (`ttlMS` on
 * the store, a misspelled downloader option) was
 * silently dropped — keys outside the recorded set
 * refuse at the boundary, the rejectUnknownThemeKeys
 * discipline.
 */
const rejectUnknownViewOnceKeys = (record, known, what, code) => {
    let keys = [];
    try {
        keys = Object.keys(record);
    }
    catch {
        fail(code, `${what} could not be read (an accessor threw)`);
    }
    for (const key of keys) {
        if (!known.has(key)) {
            // HB-982 addendum 180: the unrecognised key
            // echoes capped at 512 well-formed code
            // units, in the message and the context.
            const echoedKey = (0, safe_render_js_1.sliceWellFormed)(key, 512);
            fail(code, `${what} received an unrecognised key: ${echoedKey}`, { key: echoedKey });
        }
    }
};
const VIEW_ONCE_DOWNLOADER_OPTION_KEYS = new Set(['recentMessages', 'getMessage', 'portTimeoutMs']);
const RECENT_STORE_OPTION_KEYS = new Set(['capacity', 'ttlMs', 'now', 'maxBytes']);
/**
 * Downloads view-once media through an injected media port. One
 * instance, no module-level state.
 */
class ViewOnceDownloader {
    download;
    /** The recent-message store this downloader recovers credentials from (D-1709-A); owned by the instance. */
    recentMessages;
    getMessage;
    portTimeoutMs;
    /** HB-631 addendum 7: the dispose latch — dispose() used to leave the downloader (and its credential store) fully live. */
    disposed = false;
    /**
     * HB-631 addendum 18: the downloader generation,
     * mirrored with its store's — a download or resend
     * remember that began before a dispose -> start
     * cycle must not land credentials (or a result)
     * in the new lifecycle. The store pin refuses the
     * remember itself; this pin stops the downloader
     * paths that consult the store around it.
     */
    generation = 0;
    /** HB-1043 addendum 26: dispose waiters are registrations each await removes as it settles — the previous shared disposedSignal promise kept every await's .then reaction (and its reject closure) for the instance's whole life. */
    disposedWaiters = new Set();
    constructor(download, options = {}) {
        this.download = download;
        // fix2346 (HB-631 addendum 38): a download port or
        // options record carrying a definitive refusal
        // field states its own failure — lawful wiring
        // beside it must not construct, the
        // view-once-invalid-options verdict an error-only
        // port already earns.
        if (typeof download !== 'function' || !isLiveCallable(download) || hasDefinitiveRefusal(download)) {
            fail('view-once-invalid-options', 'ViewOnceDownloader requires a download port function');
        }
        if (options === null || typeof options !== 'object' || isArrayValue(options) || hasDefinitiveRefusal(options)) {
            fail('view-once-invalid-options', 'ViewOnceDownloader options must be an object when supplied');
        }
        rejectUnknownViewOnceKeys(options, VIEW_ONCE_DOWNLOADER_OPTION_KEYS, 'ViewOnceDownloader options', 'view-once-invalid-options');
        // HB-1004 addendum 21: snapshot each option exactly
        // once — validating recentMessages and then re-reading
        // it for the assignment let a getter answer an instance
        // twice and a plain object third, so construction passed
        // and the first download died with a raw TypeError.
        let recentMessages;
        let getMessage;
        let portTimeoutMs;
        try {
            recentMessages = options.recentMessages;
            getMessage = options.getMessage;
            portTimeoutMs = options.portTimeoutMs;
        }
        catch {
            fail('view-once-invalid-options', 'ViewOnceDownloader options could not be read (an accessor threw)');
        }
        this.portTimeoutMs = sanitizePortTimeoutMs(portTimeoutMs);
        // HB-1004 addendum 234: the instanceof probe itself
        // throws on a revoked proxy — an unprobeable store
        // takes the same structured refusal as a wrong one.
        let recentStoreUsable = recentMessages === undefined;
        if (!recentStoreUsable) {
            try {
                recentStoreUsable = recentMessages instanceof RecentMessageStore;
            }
            catch {
                recentStoreUsable = false;
            }
        }
        if (!recentStoreUsable || hasDefinitiveRefusal(recentMessages)) {
            fail('view-once-invalid-options', 'ViewOnceDownloader recentMessages must be a RecentMessageStore when supplied');
        }
        if (getMessage !== undefined && (typeof getMessage !== 'function' || !isLiveCallable(getMessage) || hasDefinitiveRefusal(getMessage))) {
            fail('view-once-invalid-options', 'ViewOnceDownloader getMessage must be a function when supplied');
        }
        this.recentMessages = recentMessages ?? new RecentMessageStore();
        // HB-775 addendum 19 (fix1828): bind getMessage to the
        // options object that carried it — a method resolver
        // reading its store/state off `this` otherwise read
        // this downloader and its audit state never moved.
        let boundGetMessage;
        try {
            boundGetMessage = getMessage === undefined ? undefined : getMessage.bind(options);
        }
        catch {
            fail('view-once-invalid-options', 'ViewOnceDownloader getMessage could not be bound to its options');
        }
        this.getMessage = boundGetMessage;
    }
    /**
     * HB-631 addendum 7: dispose latches the downloader
     * and its credential store — a disposed downloader
     * refuses further downloads and resend remembers
     * instead of refilling the store dispose emptied.
     * In-flight port awaits settle at once with the
     * disposed verdict.
     */
    dispose() {
        this.disposed = true;
        this.generation += 1;
        this.recentMessages.dispose();
        const waiters = [...this.disposedWaiters];
        this.disposedWaiters.clear();
        for (const waiter of waiters) {
            waiter();
        }
    }
    /** Revive a disposed downloader (and its store) for explicit reuse. */
    start() {
        if (!this.disposed) {
            return;
        }
        this.disposed = false;
        this.generation += 1;
        this.recentMessages.start();
    }
    assertNotDisposed(generation) {
        if (this.disposed || (generation !== undefined && generation !== this.generation)) {
            fail('view-once-disposed', 'this ViewOnceDownloader has been disposed');
        }
    }
    /**
     * HB-1043 addendum 11: one host-port await under a
     * time bound, racing the dispose signal — a port
     * that never settles used to hang the caller
     * forever. The timer is owned here and cleared as
     * the port settles; a late settlement is consumed
     * by the race handlers, never orphaned.
     */
    async awaitPortBounded(start, what) {
        let timer;
        let onDisposed;
        try {
            return await new Promise((resolve, reject) => {
                timer = setTimeout(() => {
                    reject(new errors_js_1.KernelError('runtime/view-once-port-timeout', `${what} did not settle within ${this.portTimeoutMs} ms`, {
                        timeoutMs: this.portTimeoutMs
                    }));
                }, this.portTimeoutMs);
                // HB-1043 addendum 26: a removable waiter
                // registration, deleted in the finally
                // below as this await settles — never a
                // reaction parked on a shared signal.
                onDisposed = () => {
                    reject(new errors_js_1.KernelError('runtime/view-once-disposed', 'this ViewOnceDownloader has been disposed', {}));
                };
                if (this.disposed) {
                    onDisposed();
                    return;
                }
                this.disposedWaiters.add(onDisposed);
                let started;
                try {
                    started = (0, thenable_js_1.adoptThenable)(start());
                }
                catch (error) {
                    reject(error);
                    return;
                }
                started.then(resolve, reject);
            });
        }
        finally {
            if (timer !== undefined) {
                clearTimeout(timer);
            }
            if (onDisposed !== undefined) {
                this.disposedWaiters.delete(onDisposed);
            }
        }
    }
    /**
     * Placeholder-resend recovery hook (D-1709-A addendum): a
     * message recovered from a placeholder resend is remembered
     * into the recent store, so a later download can recover its
     * credentials from there. A recovered message still wrapped in
     * a deviceSentMessage envelope is unwrapped first, at the
     * record level, exactly as the message parser unwraps it.
     * Returns how many messages were remembered.
     */
    onPlaceholderResend(recovered) {
        this.assertNotDisposed();
        // HB-631 addendum 18: pin the generation — a batch
        // that began before a dispose -> start cycle
        // remembers nothing into the new lifecycle.
        const generation = this.generation;
        // HB-982 addendum 18: pin and snapshot the batch under a
        // bound before remembering anything — iterating the
        // caller's live array let a getter-backed batch feed the
        // store without limit (and mutate mid-batch). The bound
        // matches the recent store's default capacity: a larger
        // batch could only evict itself.
        const list = [];
        if (isArrayValue(recovered)) {
            // HB-1004 addendum 144: a throwing batch element
            // getter takes the structured invalid-input refusal.
            // HB-982 addendum 63: dedupe runs during the walk
            // and the cap counts unique recovered messages
            // (by chat+id identity) — capping the raw length
            // first refused 3001 copies of one message although
            // the batch remembers one. A separate examined
            // budget keeps a lying iterator bounded. Entries
            // without a string identity keep their per-entry
            // verdict below and count individually.
            // HB-795 addendum 130 (fix1793): identity -> the kept
            // copy's slot and whether it is usable. First-wins
            // dedupe dropped a complete second copy behind an
            // incomplete first one before usefulness was judged,
            // so the store held the unusable copy. A later usable
            // copy now completes the kept slot in place; the
            // unique cap and remembered count stay one per id.
            const seenRecovered = new Map();
            const copyUsable = (entry) => {
                if ((0, exports.hasUsableMediaCredentials)(entry)) {
                    return true;
                }
                // A deviceSentMessage-wrapped copy is judged on
                // the record the remember loop unwraps it to.
                try {
                    const content = isRecord(entry) ? entry.content : undefined;
                    if (isRecord(content) && 'deviceSentMessage' in content) {
                        const unwrapped = (0, message_proto_js_1.unwrapMessageRecord)(content);
                        if (unwrapped.envelopes.includes('deviceSentMessage')) {
                            return (0, exports.hasUsableMediaCredentials)({ ...entry, content: unwrapped.record });
                        }
                    }
                }
                catch {
                    return false;
                }
                return false;
            };
            let examinedRecovered = 0;
            try {
                // HB-676 addendum 111: the batch length is
                // pinned and judged before the walk — a
                // length trap answering a non-number read
                // as an empty batch and resolved with
                // nothing remembered, instead of this
                // surface's structured refusal.
                const batchLength = recovered.length;
                if (!Number.isSafeInteger(batchLength) || batchLength < 0) {
                    fail('view-once-invalid-input', 'onPlaceholderResend batch carries an unreadable length');
                }
                if (batchLength > MAX_PLACEHOLDER_RESEND_BATCH * 64) {
                    fail('view-once-invalid-input', `onPlaceholderResend accepts at most ${MAX_PLACEHOLDER_RESEND_BATCH} recovered messages per batch`);
                }
                for (const entry of recovered) {
                    examinedRecovered++;
                    if (examinedRecovered > MAX_PLACEHOLDER_RESEND_BATCH * 64) {
                        fail('view-once-invalid-input', `onPlaceholderResend accepts at most ${MAX_PLACEHOLDER_RESEND_BATCH} recovered messages per batch`);
                    }
                    const candidate = entry;
                    const identity = isRecord(candidate) && typeof candidate.chatId === 'string' && typeof candidate.id === 'string'
                        ? `${candidate.chatId}\n${candidate.id}`
                        : undefined;
                    if (identity !== undefined) {
                        const kept = seenRecovered.get(identity);
                        if (kept !== undefined) {
                            if (!kept.usable && copyUsable(candidate)) {
                                list[kept.index] = candidate;
                                kept.usable = true;
                            }
                            continue;
                        }
                    }
                    if (list.length >= MAX_PLACEHOLDER_RESEND_BATCH) {
                        fail('view-once-invalid-input', `onPlaceholderResend accepts at most ${MAX_PLACEHOLDER_RESEND_BATCH} recovered messages per batch`);
                    }
                    if (identity !== undefined) {
                        seenRecovered.set(identity, { index: list.length, usable: copyUsable(candidate) });
                    }
                    list.push(candidate);
                }
                // HB-676 addendum 125: the walk must account
                // for the pinned batch length — an iterator
                // yielding fewer entries than the length
                // promised remembered a subset silently and
                // returned its count as the batch's verdict.
                if (examinedRecovered !== batchLength) {
                    fail('view-once-invalid-input', 'onPlaceholderResend batch could not be read (an accessor threw)');
                }
            }
            catch (error) {
                if (isKernelError(error)) {
                    throw error;
                }
                fail('view-once-invalid-input', 'onPlaceholderResend batch could not be read (an accessor threw)');
            }
        }
        else {
            list.push(recovered);
        }
        let remembered = 0;
        // HB-795 add. 13: the same recovered message listed
        // twice in one batch counted twice in the returned
        // remembered total while the store held it once.
        // Batch entries dedupe by (chatId, id) — a JSON
        // tuple, since either part may carry a separator.
        const seenBatch = new Set();
        for (const message of list) {
            try {
                if (isRecord(message)) {
                    let chatId;
                    let messageId;
                    try {
                        chatId = message.chatId;
                        messageId = message.id;
                    }
                    catch {
                        fail('view-once-invalid-input', 'onPlaceholderResend recovered message could not be read (an accessor threw)');
                    }
                    if (typeof chatId === 'string' && typeof messageId === 'string') {
                        const batchKey = JSON.stringify([chatId, messageId]);
                        if (seenBatch.has(batchKey)) {
                            continue;
                        }
                        seenBatch.add(batchKey);
                    }
                }
                let candidate = message;
                let messageContent;
                try {
                    messageContent = isRecord(message) ? message.content : undefined;
                }
                catch {
                    fail('view-once-invalid-input', 'onPlaceholderResend recovered message could not be read (an accessor threw)');
                }
                // HB-1004 addendum 166: the `in` probe is guarded
                // like the reads around it — a Proxy content whose
                // has trap throws escaped raw from this public
                // hook instead of the structured refusal.
                let hasDeviceSent = false;
                if (isRecord(message) && isRecord(messageContent)) {
                    try {
                        hasDeviceSent = 'deviceSentMessage' in messageContent;
                    }
                    catch {
                        fail('view-once-invalid-input', 'onPlaceholderResend recovered message could not be read (an accessor threw)');
                    }
                }
                if (hasDeviceSent && isRecord(messageContent)) {
                    const unwrapped = (0, message_proto_js_1.unwrapMessageRecord)(messageContent);
                    if (unwrapped.envelopes.includes('deviceSentMessage')) {
                        // HB-1004 addendum 189: the spread evaluates
                        // every enumerable getter on the message — a
                        // throwing non-identity getter escaped this
                        // public hook raw. It takes the same
                        // structured refusal as the guarded reads
                        // around it.
                        try {
                            candidate = { ...message, content: unwrapped.record };
                        }
                        catch {
                            fail('view-once-invalid-input', 'onPlaceholderResend recovered message could not be read (an accessor threw)');
                        }
                    }
                }
                // HB-853 add. 3: route through the usefulness guard —
                // a direct remember() let a resend copy WITHOUT usable
                // credentials evict the good copy already in the store,
                // the exact eviction the guard exists to prevent.
                // HB-632 addendum 3: a null / non-record entry is
                // skipped per entry (rememberIfUseful reports it)
                // instead of dereferencing into a raw TypeError that
                // aborted the rest of the batch.
                // HB-631 addendum 18: the batch stops at the
                // lifecycle boundary — entries behind a
                // reentrant dispose -> start cycle belong
                // to the dead generation, not the new one.
                this.assertNotDisposed(generation);
                if (this.rememberIfUseful(candidate)) {
                    remembered += 1;
                }
            }
            catch (error) {
                // HB-631 addendum 18: a lifecycle-boundary
                // refusal is the batch's verdict, not one
                // entry's skip.
                if (generation !== this.generation || this.disposed) {
                    throw error;
                }
                // HB-632 addendum 4: one recovered entry that
                // cannot be read or remembered (a wire-recovered
                // record without identity, say) used to abort
                // the whole batch — every later good entry lost
                // its recovery silently. Entries are isolated:
                // a failing entry is skipped and the batch
                // returns the count actually remembered.
                continue;
            }
        }
        return remembered;
    }
    /**
     * Download view-once media recovered from raw message-proto
     * bytes (D-1709-A): the recovered message is remembered into
     * the recent store and then downloaded through the normal
     * path. Bytes that recover no view-once media fail with
     * 'runtime/view-once-no-media'.
     */
    async downloadViewOnceFromRaw(rawBytes, base) {
        const recovered = (0, exports.extractViewOnceFromRawMessage)(rawBytes, base);
        if (recovered === undefined) {
            fail('view-once-no-media', 'the raw bytes carry no view-once media to download');
        }
        // HB-853 add. 3: same guard as onPlaceholderResend — a raw
        // copy without usable credentials must not evict the good
        // copy of the same message already in the recent store.
        // HB-909 addendum 5: the raw remember is non-fatal like
        // the entry remember in downloadViewOnce — a store
        // refusal here used to kill a healthy raw download
        // before it was attempted, although the recovered
        // message's own credentials were fully usable. The
        // download below re-attempts the remember and records
        // any refusal for its own verdict.
        try {
            this.rememberIfUseful(recovered);
        }
        catch (error) {
            if (!isKernelError(error)) {
                throw error;
            }
        }
        return this.downloadViewOnce(recovered);
    }
    /**
     * Download the media of a view-once message. Pass `quoted` (the
     * message the given message replies to, resolved by the caller
     * from its store) to download through a reply: when the given
     * message itself carries no view-once media, the quoted message
     * is tried instead.
     */
    async downloadViewOnce(message, quoted) {
        this.assertNotDisposed();
        // HB-631 addendum 18: pin the generation — every
        // remember and download below belongs to this
        // lifecycle only.
        const generation = this.generation;
        // HB-975 addendum 31: an array is not a stored message —
        // the quoted guard already refused arrays while the
        // direct message guard let a property-carrying array in.
        // HB-1004 addendum 130: pin content once under a guard —
        // the shape check read it four times, and a throwing
        // content getter escaped raw from this public API.
        let messageContent;
        try {
            messageContent = message && typeof message === 'object' && !Array.isArray(message) ? message.content : undefined;
        }
        catch {
            fail('view-once-invalid-input', 'downloadViewOnce requires a stored message');
        }
        if (!messageContent || typeof messageContent !== 'object' || isArrayValue(messageContent)) {
            fail('view-once-invalid-input', 'downloadViewOnce requires a stored message');
        }
        // The quoted message is validated up front with the same
        // guard as the message itself (HB-632 addendum 2): it used
        // to be checked only for `!== undefined`, so a host passing
        // `quoted: null` — the shape a failed store lookup commonly
        // returns — fell through to mediaOf(quoted), whose first
        // dereference of null.content threw a raw TypeError with no
        // code out of this public API. Any other wrong-typed quoted
        // value (a primitive, an array, a record without a content
        // object) is refused the same structured way, before the
        // direct message's early return can hide it.
        let quotedContent;
        try {
            quotedContent = quoted && typeof quoted === 'object' && !Array.isArray(quoted) ? quoted.content : undefined;
        }
        catch {
            fail('view-once-invalid-input', 'downloadViewOnce quoted message could not be read');
        }
        if (quoted !== undefined &&
            (!quotedContent || typeof quotedContent !== 'object' || isArrayValue(quotedContent))) {
            fail('view-once-invalid-input', 'downloadViewOnce requires the quoted message, when supplied, to be a stored message');
        }
        // fix2407 (HB-909 addendum 11): a message record,
        // its content, or the quoted record/content
        // carrying a definitive refusal field states its
        // own failure — the direct download takes the
        // judgement the credential predicate already took
        // (fix2189), refused up front with the invalid-input
        // verdict an error-only record earns, before the
        // copy is remembered or any branch downloads.
        if (hasDefinitiveRefusal(message) ||
            hasDefinitiveRefusal(messageContent) ||
            (quoted !== undefined && (hasDefinitiveRefusal(quoted) || hasDefinitiveRefusal(quotedContent)))) {
            fail('view-once-invalid-input', 'downloadViewOnce requires a stored message carrying no definitive refusal');
        }
        // HB-1004 addendum 179: pin each identity once at the
        // entry — lookup, remember, re-fetch, and recovery below
        // all key on the pin, never on a re-read.
        const messagePin = pinIdentity(message);
        const quotedPin = quoted !== undefined ? pinIdentity(quoted) : undefined;
        // Every message this surface sees is remembered into the
        // recent store (D-1709-A): it is the credential-recovery
        // source when a later copy of the same message arrives
        // with its key already gone.
        // HB-909 addendum 2: the quoted copy is remembered lazily
        // below, once the direct branch has failed — remembering
        // it here let a store refusal for the quoted copy kill a
        // download the direct message fully satisfied.
        // HB-909 addendum 3: the entry remember is non-fatal
        // the same way — a store refusal here (a clock failure,
        // a copy-budget overflow) used to reject the whole
        // download before the direct branch ran, although the
        // message's own credentials were fully usable. The
        // failure is recorded like a re-fetch failure below
        // and reported only when no branch yields media.
        let refetchFailure;
        try {
            this.rememberIfUseful(message, messagePin);
        }
        catch (error) {
            refetchFailure = error;
        }
        // HB-631 addendum 18: the entry remember reads host
        // code (getters, the store clock) — a reentrant
        // dispose -> start cycle there ends this download
        // with the disposed verdict instead of resolving
        // it in the new lifecycle.
        this.assertNotDisposed(generation);
        // Sufficiency gate (D-1715-A): a stored message that is a
        // placeholder stub or carries media without usable
        // credentials is not hydrated as if whole — it is re-fetched
        // through the getMessage port when one is wired, and the
        // recent store is the fallback after that.
        // HB-909 addendum 1: a re-fetch that THROWS is recorded, not
        // propagated — the remaining branches (the quoted message,
        // the recent store) may still yield the media, and the
        // throw must not cancel them before they run. The branch
        // whose re-fetch failed continues with its original copy;
        // the recorded failure is reported only when no branch
        // yields media (below).
        const resolveBranch = async (candidate, pin) => {
            try {
                return await this.resolveSufficient(candidate, pin);
            }
            catch (error) {
                if (refetchFailure === undefined) {
                    refetchFailure = error;
                }
                return candidate;
            }
        };
        const resolvedMessage = await resolveBranch(message, messagePin);
        // HB-909 addendum 7 (fix1244): a branch's credential
        // verdict (key-missing / no-locator) falls through
        // to the next branch instead of escaping — the
        // quoted copy is not yet remembered when the direct
        // branch throws, and the recent loop never ran
        // behind a quoted throw. The first credential
        // verdict is reported only when no branch yields
        // media; every other verdict keeps propagating.
        let credentialFailure;
        const tryBranch = async (candidate, media, pin) => {
            this.assertNotDisposed(generation);
            try {
                return await this.downloadMedia(candidate, media, pin);
            }
            catch (error) {
                if (isKernelError(error) &&
                    (error.code === 'runtime/view-once-key-missing' || error.code === 'runtime/view-once-no-locator')) {
                    if (credentialFailure === undefined) {
                        credentialFailure = error;
                    }
                    return undefined;
                }
                throw error;
            }
        };
        // HB-1004 addendum 297: each branch's selection is
        // read once and its envelope pin rides to the
        // final verdict below.
        const directSelection = mediaSelectionOf(resolvedMessage);
        const direct = directSelection.media;
        if (direct !== undefined && isMarkedViewOnce(resolvedMessage, direct)) {
            const directResult = await tryBranch(resolvedMessage, direct, messagePin);
            if (directResult !== undefined) {
                return directResult;
            }
        }
        // HB-909: the quoted message is resolved only once the
        // direct copy has failed to yield view-once media —
        // lazily, not eagerly alongside it. Resolving it up front
        // let a failing quoted re-fetch (an insufficient quoted
        // stub whose getMessage port throws) fail a download the
        // direct message fully satisfied, with the misleading
        // view-once-refetch-failed verdict of the fallback path
        // reported for a primary path that was never tried.
        // HB-909 addendum 2: the quoted copy is also remembered
        // only here, and a store refusal for it is recorded like
        // a re-fetch failure rather than propagated — the quoted
        // download may still stand on its own credentials, with
        // recovery through the store simply unavailable.
        let resolvedQuoted;
        if (quoted !== undefined) {
            try {
                this.rememberIfUseful(quoted, quotedPin);
            }
            catch (error) {
                if (!(isKernelError(error))) {
                    throw error;
                }
                // HB-909 addendum 4: the quoted store refusal
                // is recorded like the entry remember's —
                // discarding it lost the store failure and
                // the final verdict blamed the media
                // (view-once-no-media / not-view-once)
                // instead of the store that actually failed.
                if (refetchFailure === undefined) {
                    refetchFailure = error;
                }
            }
            resolvedQuoted = await resolveBranch(quoted, quotedPin);
        }
        const quotedSelection = resolvedQuoted !== undefined ? mediaSelectionOf(resolvedQuoted) : undefined;
        if (resolvedQuoted !== undefined) {
            const quotedMedia = quotedSelection?.media;
            if (quotedMedia !== undefined && isMarkedViewOnce(resolvedQuoted, quotedMedia)) {
                const quotedResult = await tryBranch(resolvedQuoted, quotedMedia, quotedPin);
                if (quotedResult !== undefined) {
                    return quotedResult;
                }
            }
        }
        // Fallback `direct || fromRecent` (D-1715-A): when neither
        // the direct nor the quoted copy yields view-once media, a
        // remembered copy of either — recovered earlier with its
        // credentials intact — is tried before giving up.
        for (const [candidate, pin] of [
            [resolvedMessage, messagePin],
            [resolvedQuoted, quotedPin]
        ]) {
            if (candidate === undefined) {
                continue;
            }
            const recent = this.recentCopy(candidate, pin);
            if (recent !== undefined && recent !== candidate) {
                const recentMedia = mediaOf(recent);
                if (recentMedia !== undefined && isMarkedViewOnce(recent, recentMedia)) {
                    const recentResult = await tryBranch(recent, recentMedia, pin);
                    if (recentResult !== undefined) {
                        return recentResult;
                    }
                }
            }
        }
        // HB-909 addendum 7 (fix1244): no branch yielded
        // media — the recorded credential verdict is the
        // branch failure that kept every copy from
        // downloading, reported ahead of the re-fetch
        // record it may have ridden behind.
        if (credentialFailure !== undefined) {
            throw credentialFailure;
        }
        // HB-909 addendum 1: no branch yielded media — a recorded
        // re-fetch failure is the verdict that explains why the
        // fallback chain ran on stale copies, so it is reported
        // with its original (structured) error instead of the
        // no-media / not-view-once verdicts below.
        // HB-823 addendum 3: a recorded failure that is not
        // already structured is wrapped here — no raw throw
        // leaves this API without a code.
        if (refetchFailure !== undefined) {
            if (isKernelError(refetchFailure)) {
                throw refetchFailure;
            }
            fail('view-once-refetch-failed', 'the view-once re-fetch port failed', {
                reason: (0, errors_js_1.safeErrorMessage)(refetchFailure)
            });
        }
        // HB-632 add. 1: a message whose envelope carries a valid
        // view-once version IS view-once — when its media slot is
        // malformed (mediaOf skipped it) or absent, the failure is
        // "no media", not "not view-once". Only a message (and
        // quoted message, when supplied) with media present and
        // NOTHING marked earns not-view-once.
        const marked = directSelection.envelopeMarked || (quotedSelection?.envelopeMarked ?? false);
        if (!marked &&
            (direct !== undefined ||
                quotedSelection?.media !== undefined ||
                hasMediaSlot(resolvedMessage) ||
                (resolvedQuoted !== undefined && hasMediaSlot(resolvedQuoted)))) {
            fail('not-view-once', 'the message (and its quoted message, when supplied) is not marked view-once');
        }
        return fail('view-once-no-media', 'the message carries no image or video media to download');
    }
    /**
     * Remember a message unless a remembered copy already carries
     * usable credentials this copy lacks. Returns false only for a
     * null / non-record value (HB-632 addendum 3), which the caller
     * skips; every record-shaped value either remembers or fails
     * with the store's structured verdict.
     */
    rememberIfUseful(message, pin) {
        if (!isRecord(message)) {
            return false;
        }
        // fix2189 (HB-909 addendum 10): a copy carrying a
        // definitive refusal field (record or content)
        // never enters the recent store — remembering it
        // could evict the good copy it claims to replace.
        // fix2237 (HB-631 addendum 36): the same holds for
        // a refused media slot or its credential bytes,
        // which the store writer now refuses outright —
        // the internal path skips it quietly instead of
        // recording a store refusal.
        let messageContent;
        try {
            messageContent = message.content;
        }
        catch {
            messageContent = undefined;
        }
        if (hasDefinitiveRefusal(message) ||
            hasDefinitiveRefusal(messageContent) ||
            mediaCandidatesOfContent(messageContent).some((candidate) => candidate.snapshot.definitive)) {
            return true;
        }
        // HB-1004 addendum 179: one pinned identity feeds both
        // the eviction lookup and the remember — re-reading the
        // identity inside remember() let a flipping chatId
        // getter pass the lookup under one identity and store
        // under another, evicting the good copy. An unreadable
        // identity pins nothing and falls through to remember(),
        // whose guarded snapshot lands the structured verdict
        // (HB-1004 addendum 166).
        const identity = pin ?? pinIdentity(message);
        const existing = identity !== undefined ? this.recentMessages.get(identity.chatId, identity.id) : undefined;
        // HB-853 addendum 5: hasUsableMediaCredentials judges
        // the selected marked candidate, so a mixed copy whose
        // credentials sit on an unselected slot no longer
        // evicts a remembered copy that can actually serve
        // the download.
        // HB-1004 addendum 305: the incoming verdict judges
        // the pinned envelope (one read), and the pin rides
        // into remember() so the stored copy carries the
        // same mark the verdict relied on — the copy's own
        // re-read of a flipping getter no longer decides
        // what lands in the store.
        const envelopePin = pinnedEnvelopeVersion(message);
        let incomingUsable = false;
        try {
            incomingUsable = hasUsableMediaCredentialsInContent(message.content, envelopePin !== undefined);
        }
        catch {
            incomingUsable = false;
        }
        if (existing !== undefined && (0, exports.hasUsableMediaCredentials)(existing) && !incomingUsable) {
            return true;
        }
        this.recentMessages.remember(message, identity, envelopePin ?? null);
        return true;
    }
    /** The remembered copy of a message, when the store holds one. */
    recentCopy(message, pin) {
        // HB-1004 addendum 179: recovery keys on the pinned
        // identity — a re-read here let a flipping getter hide
        // the remembered copy from the recovery it exists for.
        // An unreadable identity names no remembered copy,
        // never a raw escape (HB-1004 addendum 166).
        const identity = pin ?? pinIdentity(message);
        if (identity === undefined) {
            return undefined;
        }
        // HB-909 addendum 6: a store clock failure during
        // the recovery consult is "no remembered copy",
        // not the download's verdict — the consult used
        // to replace the credential verdict
        // (view-once-key-missing) with the infrastructure
        // one whenever the clock died mid-consult.
        try {
            return this.recentMessages.get(identity.chatId, identity.id);
        }
        catch (error) {
            if (isKernelError(error) && error.code === 'runtime/recent-store-clock-failed') {
                return undefined;
            }
            throw error;
        }
    }
    /**
     * Apply the sufficiency gate (D-1715-A) to one stored message:
     * sufficient messages pass through untouched; an insufficient
     * one is re-fetched through the getMessage port when wired,
     * and the re-fetched copy wins only when it is itself a valid
     * stored message.
     */
    async resolveSufficient(message, pin) {
        if (this.getMessage === undefined || (0, exports.isSufficientStoredMessage)(message)) {
            return message;
        }
        // HB-1007 addendum 8: pin the requested identity once —
        // the re-fetch answer is bound to exactly this pair.
        // HB-1004 addendum 179: the pin is the one taken at the
        // download entry, so the re-fetch keys on the same
        // identity the lookup and remember used. An unreadable
        // identity cannot be re-fetched; the original copy
        // stands and the caller's structured verdicts judge it.
        const identity = pin ?? pinIdentity(message);
        if (identity === undefined) {
            return message;
        }
        const requestChatId = identity.chatId;
        const requestId = identity.id;
        let refetched;
        // fix2541 (HB-909 addendum 13): the re-fetched record
        // was judged, the Promise carrying it was not — a
        // lawful copy inside a Promise carrying a definitive
        // refusal field was accepted and its credentials
        // downloaded. The Promise is judged before adoption
        // and settled first so its rejection cannot orphan;
        // the refusal is recorded here and the copy is
        // neither accepted nor remembered below, exactly
        // like a definitive record.
        let refetchPromiseDefinitive = false;
        try {
            refetched = await this.awaitPortBounded(() => {
                const pending = this.getMessage({
                    chatId: requestChatId,
                    id: requestId
                });
                if (hasDefinitiveRefusal(pending)) {
                    (0, thenable_js_1.settleThenable)(pending);
                    refetchPromiseDefinitive = true;
                    return undefined;
                }
                return pending;
            }, 'the view-once re-fetch port');
        }
        catch (error) {
            // HB-823: a structured port failure keeps its own code;
            // a raw rejection is wrapped — a port failure must not
            // escape this API without a code.
            if (isKernelError(error)) {
                throw error;
            }
            fail('view-once-refetch-failed', 'the view-once re-fetch port failed', {
                reason: (0, errors_js_1.safeErrorMessage)(error)
            });
        }
        // HB-909 addenda 8/9 (fix1954/fix2037): only
        // undefined is an absent re-fetch — a false/null or
        // any other primitive/array answer is the store's
        // definitive refusal, recorded as a re-fetch failure
        // like a throw instead of read as absent, which
        // blamed the media for the store's refusal.
        if (refetched !== undefined && !isRecord(refetched)) {
            fail('view-once-refetch-failed', 'the view-once re-fetch port refused the re-fetch');
        }
        // fix2189 (HB-909 addendum 10): a re-fetched record
        // carrying a definitive refusal field is the same
        // refusal in record shape — it is neither accepted
        // nor remembered, and the original copy stands for
        // the caller's verdicts, exactly like an unusable
        // re-fetch answer below.
        if (refetchPromiseDefinitive || hasDefinitiveRefusal(refetched)) {
            return message;
        }
        // HB-1007 addendum 8: the re-fetched copy must be the
        // message that was asked for — a port answering a
        // different message (another chat, another id) used to
        // have that foreign message downloaded and cached
        // under its own identity as if it were this one.
        // Identity is read once and bound to the request
        // before anything is remembered or returned; a
        // mismatch falls back to the original copy, exactly
        // like an unusable re-fetch answer.
        // HB-823 addendum 3: the content read is guarded like
        // the identity reads — a throwing content getter on
        // the port's answer escaped raw from this acceptance
        // check. An unreadable re-fetch is an unusable one.
        let refetchedContent;
        try {
            refetchedContent = isRecord(refetched) ? refetched.content : undefined;
        }
        catch {
            return message;
        }
        // fix2189 (HB-909 addendum 10): the refusal may sit
        // on the content, the selected media slot, or its
        // credential bytes instead of the record — each
        // leaves the re-fetch unaccepted and unremembered.
        if (hasDefinitiveRefusal(refetchedContent)) {
            return message;
        }
        if (mediaOfContent(refetchedContent, isRecord(refetched) && isEnvelopeMarkedViewOnce(refetched))?.snapshot.definitive === true) {
            return message;
        }
        if (isRecord(refetched) && isRecord(refetchedContent)) {
            let refetchedId;
            let refetchedChatId;
            try {
                refetchedId = refetched.id;
                refetchedChatId = refetched.chatId;
            }
            catch {
                return message;
            }
            if (refetchedId === requestId && refetchedChatId === requestChatId) {
                // HB-1007 addendum 10: identity alone does not
                // earn acceptance — an empty stub answering the
                // right identity used to overwrite the marked
                // original in the store and flip its verdict.
                // The re-fetch must be sufficient or not worse
                // than the copy it replaces.
                if (!isRefetchNonRegressive(message, refetched)) {
                    return message;
                }
                this.rememberIfUseful(refetched, identity);
                return refetched;
            }
        }
        return message;
    }
    async downloadMedia(message, found, pin) {
        // HB-1004 addendum 180: the download judges the snapshot
        // pinned at selection — the same read selection and the
        // recovery check judged. Re-snapshotting here let a
        // flipping mediaKey getter present a corrupt key to the
        // download after passing both earlier gates, with the
        // store's good copy never consulted.
        let snapshot = found.snapshot;
        // HB-1004 addendum 179: the failure contexts name the
        // pinned identity; without a pin the identity is read
        // once under a guard (HB-1004 addendum 166) — reading
        // chatId/id inside a fail() call let a throwing getter
        // replace the structured verdict with a raw throw.
        let messageChatId = pin?.chatId;
        let messageId = pin?.id;
        if (pin === undefined) {
            try {
                messageChatId = message.chatId;
                messageId = message.id;
            }
            catch {
                messageChatId = undefined;
                messageId = undefined;
            }
            // fix2055 (HB-982 addendum 233): the unpinned
            // re-read takes the pin's caps — an over-cap
            // identity names nothing in the failure context
            // instead of echoing whole there.
            if (typeof messageChatId === 'string' && messageChatId.length > 256) {
                messageChatId = undefined;
            }
            if (typeof messageId === 'string' && messageId.length > 1024) {
                messageId = undefined;
            }
        }
        // HB-853 addendum 5: the recovery consult is keyed to
        // the candidate being downloaded — credentials on a
        // different, unselected slot do not make this download
        // credentialed, and a remembered copy recovers it only
        // when its own selected candidate of the same kind
        // carries usable credentials.
        if (!snapshot.usable) {
            // Credential recovery (D-1709-A): before declaring the
            // download impossible, consult the recent store — a
            // remembered copy of this same message may still carry
            // the credentials this copy lost. The consult runs
            // whenever this copy's credentials are not usable as
            // they stand: HB-853 (a key that is present but not
            // exactly 32 bytes is corrupt, not usable) and HB-854
            // (the locator is gone even though the key survived)
            // both used to skip the consult and fail outright.
            const recent = this.recentCopy(message, pin);
            if (recent !== undefined && recent !== message) {
                const recovered = mediaOf(recent);
                if (recovered !== undefined && recovered.kind === found.kind && recovered.snapshot.usable) {
                    snapshot = recovered.snapshot;
                }
            }
        }
        // fix2189 (HB-909 addendum 10): a selected slot
        // carrying a definitive refusal field has no
        // downloadable media, however complete its
        // credentials read — a clean remembered copy
        // above is the only way past this gate.
        if (snapshot.definitive) {
            fail('view-once-no-media', 'the view-once media slot carried a definitive refusal', {
                chatId: messageChatId,
                id: messageId
            });
        }
        const mediaKey = snapshot.mediaKey;
        const urlInput = snapshot.url;
        const directPathInput = snapshot.directPath;
        const fileSha256 = snapshot.fileSha256;
        const fileEncSha256 = snapshot.fileEncSha256;
        const captionInput = snapshot.caption;
        // HB-853 addendum 6: a plaintext blob (enc hash ==
        // plain hash) needs no media key at all — the
        // download layer already fetches it keyless, but
        // this gate refused it as key-missing. The gate
        // passes on a usable key OR the plaintext pair,
        // and only a usable key rides into the request.
        const hasUsableKey = isBytes(mediaKey) && trueByteLength(mediaKey) === 32;
        if (!hasUsableKey && !isPlaintextHashPair(fileSha256, fileEncSha256)) {
            // The recorded clear error: the media key is gone, so the
            // media can never be decrypted — say so, do not guess.
            // HB-853 addendum 2: the gate used to refuse only a
            // zero-length key, so a corrupt 16/33-byte key that
            // survived recovery was handed to the media port and
            // rejected across the layer boundary as
            // service/invalid-request instead of this code. The
            // predicate above already demands exactly 32 bytes;
            // the gate now demands the same.
            fail('view-once-key-missing', 'the view-once media key is gone, so this media can no longer be downloaded', {
                chatId: messageChatId,
                id: messageId
            });
        }
        // HB-853 addendum 1: an empty-string locator is no locator
        // (the predicate says the same) — it must fail here with
        // the no-locator error, not ride to the port as url: ''.
        // HB-853 addendum 4: the same for a locator whose shape the
        // downloader refuses (relative/parent-segment directPath,
        // http or off-allowlist url) — only a locator the download
        // can actually use counts, and only that locator is
        // forwarded, so an invalid directPath cannot shadow a
        // valid url through the downloader's directPath priority.
        let hasUrl = (0, media_js_1.isValidMediaDownloadUrl)(urlInput);
        // HB-878 addendum 32 (fix1672): the gate judges the
        // server-issued domain fix1508 widened the download
        // gate to — the WithQuery predicate refused the
        // genuine base64-query locator before the download
        // port was ever called. The normalised form is what
        // the request forwards.
        const normalizedDirectPath = (0, media_js_1.normalizeServerIssuedDirectPath)(directPathInput);
        const hasDirectPath = normalizedDirectPath !== undefined;
        // HB-878 addendum 17: the two locators name ONE blob —
        // a url whose pathname disagrees with the directPath
        // used to ride to the download port beside it, so a
        // port consumer preferring the url fetched a different
        // blob than the directPath names. The directPath is
        // the locator the downloader prefers, so the
        // disagreeing url is dropped (the addendum 11
        // discipline the inspector already applies).
        // HB-878 addendum 32 (fix1672): agreement compares
        // the normalised directPath's pathname — the raw
        // comparison could never match a query-carrying
        // directPath against a url pathname.
        if (hasUrl && hasDirectPath) {
            let pathname;
            try {
                pathname = new URL(urlInput).pathname;
            }
            catch {
                pathname = undefined;
            }
            const directPathname = normalizedDirectPath.includes('?')
                ? normalizedDirectPath.slice(0, normalizedDirectPath.indexOf('?'))
                : normalizedDirectPath;
            if (pathname !== directPathname) {
                hasUrl = false;
            }
        }
        if (!hasUrl && !hasDirectPath) {
            fail('view-once-no-locator', 'the view-once media carries neither a url nor a directPath', { chatId: messageChatId, id: messageId });
        }
        const request = {
            ...(hasUsableKey ? { mediaKey: mediaKey } : {}),
            mediaType: found.kind,
            // HB-724: forward the recorded hashes so an unencrypted
            // view-once blob (enc hash == plain hash) can take the
            // plaintext path in the media service instead of failing
            // decryption it never needed.
            // HB-853 addendum 4: only a real 32-byte digest is
            // forwarded — a wrong-length hash was handed to the port
            // and refused across the layer boundary as
            // service/invalid-request, even when key and locator
            // were perfectly usable without it.
            ...(isBytes(fileSha256) && trueByteLength(fileSha256) === 32 ? { fileSha256 } : {}),
            ...(isBytes(fileEncSha256) && trueByteLength(fileEncSha256) === 32 ? { fileEncSha256 } : {}),
            ...(hasUrl ? { url: urlInput } : {}),
            ...(hasDirectPath ? { directPath: normalizedDirectPath } : {})
        };
        // HB-823: a structured port failure keeps its own code; a
        // raw rejection is wrapped — a port failure must not escape
        // this API without a code.
        // HB-823 add. 1: Promise.resolve(...) first — a port that
        // returns a plain value instead of a promise used to throw
        // a raw TypeError from the .catch call itself, before the
        // wrapping below could run.
        // HB-823 addendum 2: the port call itself is wrapped —
        // evaluating it as adoptThenable's argument let a
        // SYNCHRONOUS throw (a revoked-proxy port included)
        // escape before the adoption, and before the wrapping
        // below, with no code at all. Starting the call under
        // a try turns that throw into the rejection the
        // wrapping already handles (the HB-676 addendum 20
        // startUpload pattern).
        const startDownload = () => {
            try {
                const pending = this.download(request);
                // fix2540 (HB-909 addendum 12): the download
                // bytes were judged, the Promise carrying
                // them was not — lawful bytes inside a
                // Promise carrying a definitive refusal
                // field were returned as view-once media.
                // The Promise is judged before adoption
                // and settled first so its rejection
                // cannot orphan; the refusal takes the
                // invalid-response verdict definitive
                // bytes take.
                if (hasDefinitiveRefusal(pending)) {
                    (0, thenable_js_1.settleThenable)(pending);
                    fail('view-once-invalid-response', 'the download port Promise carried a definitive refusal');
                }
                return (0, thenable_js_1.adoptThenable)(pending);
            }
            catch (error) {
                return Promise.reject(error);
            }
        };
        const data = await this.awaitPortBounded(startDownload, 'the view-once download port').then(undefined, (error) => {
            if (isKernelError(error)) {
                throw error;
            }
            return fail('view-once-download-failed', 'the view-once download port failed', {
                reason: (0, errors_js_1.safeErrorMessage)(error)
            });
        });
        if (!isBytes(data)) {
            fail('view-once-invalid-response', 'the download port did not return bytes');
        }
        // fix2189 (HB-909 addendum 10): download bytes
        // carrying a definitive refusal field are a failed
        // download, not view-once media.
        if (hasDefinitiveRefusal(data)) {
            fail('view-once-invalid-response', 'the download port returned bytes carrying a definitive refusal');
        }
        // HB-676 addendum 120: zero bytes is not a download —
        // an empty answer used to resolve as a successful
        // view-once download carrying no media at all, with
        // no verdict naming the port's empty response.
        if (trueByteLength(data) <= 0) {
            fail('view-once-invalid-response', 'the download port returned no bytes');
        }
        // fix2082 (HB-982 addendum 243): the port result length
        // is capped before the copy below, at the media
        // download ceiling (1 GiB) — every sibling media
        // surface is capped, but a port answering an unbounded
        // result was accepted and copied whole (peak memory
        // twice the result) with no verdict.
        if (trueByteLength(data) > MAX_DOWNLOAD_RESULT_BYTES) {
            fail('view-once-invalid-response', `the download port returned more than the limit of ${MAX_DOWNLOAD_RESULT_BYTES} bytes`, {
                limit: MAX_DOWNLOAD_RESULT_BYTES
            });
        }
        // HB-1004 addendum 289: the result carries its own
        // copy — the port's buffer used to ride out
        // verbatim, so a port reusing its buffer rewrote
        // a result already handed back, and a view over
        // a large buffer pinned the whole parent.
        const result = { type: found.kind, data: (0, safe_render_js_1.copyIntrinsicBytes)(data) };
        // HB-1018 addendum 62: a lone-surrogate caption is not
        // a caption — it is omitted like an absent one instead
        // of surfacing verbatim in the result.
        // HB-1018 addendum 80: a control-bearing caption is
        // omitted the same way — the download itself stands,
        // only the caption is dropped (read side: omit, never
        // refuse the media for its caption).
        // HB-1018 addendum 88: bidi/zero-width marks (in
        // CAPTION_CONTROL now) and a caption past the length
        // cap are dropped the same way.
        if (typeof captionInput === 'string' &&
            captionInput.length <= MAX_CAPTION_LENGTH &&
            !(0, safe_render_js_1.hasLoneSurrogate)(captionInput) &&
            !CAPTION_CONTROL.test(captionInput)) {
            result.caption = captionInput;
        }
        return result;
    }
}
exports.ViewOnceDownloader = ViewOnceDownloader;
/**
 * True when a stored message's media slot carries credentials a
 * download can actually use: a full-length media key plus a url
 * or directPath locator (D-1709-A's recorded usability
 * predicate). HB-853: the key must be exactly 32 bytes — a
 * truncated/corrupt key (e.g. 16 bytes) is NOT usable: treating
 * it as usable let it evict the intact copy from the recent
 * store, pass the sufficiency gate, and suppress the credential
 * recovery, leaving the media permanently undownloadable.
 * HB-853 addendum 1: the locator half has the same shape — an
 * EMPTY-string url/directPath is a string, so it counted as
 * usable and did the same eviction/gate/recovery damage, while
 * the media inspector in this same tree already treats '' as
 * no location. A usable locator must be a non-empty string.
 * HB-853 addendum 4: the predicate must not be looser than the
 * download it vouches for in the remaining facets either — a
 * hash that is present but not exactly 32 bytes is refused by
 * the media service before any fetch, and so is a locator whose
 * shape it rejects (relative/parent-segment directPath, http or
 * off-allowlist url); counting either as usable did the same
 * eviction/gate/recovery damage. A present hash must be a real
 * 32-byte digest, and the locator must be one the downloader
 * accepts (the shared media.ts predicates).
 * Malformed shapes are simply not usable — this is a predicate,
 * not a validator, so it never throws.
 */
// HB-853 addendum 6: the plaintext pair — both hashes
// present as measurable 32-byte values and byte-equal —
// names a blob that is its own plaintext, downloadable
// with no media key (the download layer's HB-724 path).
const isPlaintextHashPair = (fileSha256, fileEncSha256) => {
    if (!isBytes(fileSha256) || !isBytes(fileEncSha256)) {
        return false;
    }
    if (trueByteLength(fileSha256) !== 32 || trueByteLength(fileEncSha256) !== 32) {
        return false;
    }
    try {
        for (let i = 0; i < 32; i++) {
            if (fileSha256[i] !== fileEncSha256[i]) {
                return false;
            }
        }
    }
    catch {
        return false;
    }
    return true;
};
/**
 * HB-1004 addendum 180: snapshot the credential fields exactly
 * once (byte fields copied when measurable at 32 bytes) and
 * judge usability from that snapshot. Candidate selection
 * pins the snapshot with the candidate, so the recovery check
 * and the download judge the same read selection judged.
 * HB-1004 addendum 152: the snapshot reads are guarded — an
 * unreadable field reads as absent.
 */
const snapshotMediaCredentials = (mediaInput) => {
    const media = mediaInput;
    const read = (key) => {
        try {
            return media[key];
        }
        catch {
            return undefined;
        }
    };
    const copyBytes = (value) => isBytes(value) && trueByteLength(value) === 32 ? new Uint8Array(value) : value;
    const mediaKeyRaw = read('mediaKey');
    const fileSha256Raw = read('fileSha256');
    const fileEncSha256Raw = read('fileEncSha256');
    const mediaKey = copyBytes(mediaKeyRaw);
    const fileSha256 = copyBytes(fileSha256Raw);
    const fileEncSha256 = copyBytes(fileEncSha256Raw);
    const url = read('url');
    const directPath = read('directPath');
    const caption = read('caption');
    const hashUsable = (value) => value === undefined || (isBytes(value) && trueByteLength(value) === 32);
    // fix2189 (HB-909 addendum 10): the slot record and
    // its credential bytes are judged on the raw reads —
    // the copies above shed any refusal field the port
    // attached, so judging the snapshot alone would read
    // a refused slot as credentialed.
    const definitive = hasDefinitiveRefusal(media) ||
        hasDefinitiveRefusal(mediaKeyRaw) ||
        hasDefinitiveRefusal(fileSha256Raw) ||
        hasDefinitiveRefusal(fileEncSha256Raw);
    // HB-878 addendum 32 (fix1672): the credential verdicts
    // judge the server-issued domain too — a stored
    // base64-query locator read as uncredentialed while the
    // downloader would have accepted it.
    const usable = !definitive &&
        ((isBytes(mediaKey) &&
            trueByteLength(mediaKey) === 32 &&
            hashUsable(fileSha256) &&
            hashUsable(fileEncSha256)) ||
            isPlaintextHashPair(fileSha256, fileEncSha256)) &&
        ((0, media_js_1.isValidMediaDownloadUrl)(url) || (0, media_js_1.isValidServerIssuedDirectPath)(directPath));
    return { mediaKey, fileSha256, fileEncSha256, url, directPath, caption, usable, definitive };
};
const hasUsableMediaCredentialsInContent = (content, envelopeMarked = false) => {
    // HB-853 addendum 5: credentials are judged on the
    // candidate selection would download, not on any
    // candidate — a complete unmarked slot used to shadow a
    // marked slot without credentials, so the message read
    // as credentialed while its download failed key-missing,
    // the mixed copy evicted the good recent copy, and
    // recovery was skipped. Selection already prefers the
    // first marked-and-credentialed candidate (HB-633
    // addendum 9), so judging the selected candidate keeps
    // that case credentialed and refuses only the shadowed
    // one.
    // fix2189 (HB-909 addendum 10): a content record
    // carrying a definitive refusal field is not
    // credentialed, whatever its slot carries.
    if (hasDefinitiveRefusal(content)) {
        return false;
    }
    const selected = mediaOfContent(content, envelopeMarked);
    return selected !== undefined && selected.snapshot.usable;
};
const hasUsableMediaCredentials = (message) => {
    // HB-1004 addendum 144: the never-throws contract — a
    // throwing getter anywhere in the message graph reads as
    // "not usable", never a raw escape.
    try {
        if (!isRecord(message)) {
            return false;
        }
        // fix2189 (HB-909 addendum 10): a message record
        // carrying a definitive refusal field is not
        // credentialed, whatever its content carries.
        if (hasDefinitiveRefusal(message)) {
            return false;
        }
        return hasUsableMediaCredentialsInContent(message.content, isEnvelopeMarkedViewOnce(message));
    }
    catch {
        return false;
    }
};
exports.hasUsableMediaCredentials = hasUsableMediaCredentials;
/**
 * The sufficiency gate for a stored-message lookup (D-1715-A): a
 * cached message is NOT sufficient when it is a placeholder stub
 * (its content carries no payload at all) or when it carries a
 * media slot whose credentials cannot be used — such a message
 * must be re-fetched rather than hydrated as if it were whole.
 * Messages with real non-media content, and media messages with
 * usable credentials, are sufficient. Never throws.
 */
const isSufficientStoredMessage = (message) => {
    // HB-1004 addendum 144: never throws — a throwing content
    // getter reads as insufficient, so the caller re-fetches.
    try {
        return isSufficientStoredMessageInner(message);
    }
    catch {
        return false;
    }
};
exports.isSufficientStoredMessage = isSufficientStoredMessage;
const isSufficientStoredMessageInner = (message) => {
    if (!isRecord(message)) {
        return false;
    }
    // fix2189 (HB-909 addendum 10): a message or content
    // record carrying a definitive refusal field is not
    // sufficient, whatever payload rides beside it.
    if (hasDefinitiveRefusal(message)) {
        return false;
    }
    // HB-1004 addendum 38: snapshot the content exactly once
    // and judge that one object — re-reading message.content
    // for the keys, the slot check, and the credential check
    // let a getter present a placeholder stub as sufficient.
    const content = message.content;
    if (!isRecord(content) || hasDefinitiveRefusal(content)) {
        return false;
    }
    if (Object.keys(content).length === 0) {
        return false;
    }
    if (hasMediaSlotContent(content)) {
        return hasUsableMediaCredentialsInContent(content, isEnvelopeMarkedViewOnce(message));
    }
    return true;
};
/**
 * HB-1007 addendum 10: whether a re-fetched copy may replace
 * the insufficient original. A sufficient copy always may.
 * An insufficient one may only when it loses nothing the
 * original carried: a content payload, a media slot, and a
 * view-once mark are each preserved or gained, never dropped
 * — an empty stub answering a marked original is regression,
 * not hydration. Every read is guarded; an unreadable facet
 * reads as absent.
 */
const isRefetchNonRegressive = (original, refetched) => {
    if ((0, exports.isSufficientStoredMessage)(refetched)) {
        return true;
    }
    const contentKeyCount = (message) => {
        try {
            const content = isRecord(message) ? message.content : undefined;
            return isRecord(content) ? Object.keys(content).length : 0;
        }
        catch {
            return 0;
        }
    };
    const messageMarked = (message) => {
        if (isEnvelopeMarkedViewOnce(message)) {
            return true;
        }
        const found = mediaOf(message);
        return found !== undefined && found.marked;
    };
    if (contentKeyCount(original) > 0 && contentKeyCount(refetched) === 0) {
        return false;
    }
    if (hasMediaSlot(original) && !hasMediaSlot(refetched)) {
        return false;
    }
    if (messageMarked(original) && !messageMarked(refetched)) {
        return false;
    }
    // HB-1007 addendum 11 (fix1242): the credential facets
    // are preserved or gained like the mark — an
    // insufficient re-fetch that loses the original's
    // valid 32-byte key (or plaintext hash pair) or its
    // valid locator is regression: accepting it overwrote
    // the stored copy and destroyed the one credential
    // half a later copy could have completed.
    const credentialFacets = (message) => {
        try {
            const snapshot = mediaOf(message)?.snapshot;
            if (snapshot === undefined) {
                return { key: false, locator: false };
            }
            return {
                key: (isBytes(snapshot.mediaKey) && trueByteLength(snapshot.mediaKey) === 32) ||
                    isPlaintextHashPair(snapshot.fileSha256, snapshot.fileEncSha256),
                locator: (0, media_js_1.isValidMediaDownloadUrl)(snapshot.url) || (0, media_js_1.isValidServerIssuedDirectPath)(snapshot.directPath)
            };
        }
        catch {
            return { key: false, locator: false };
        }
    };
    const originalFacets = credentialFacets(original);
    const refetchedFacets = credentialFacets(refetched);
    if (originalFacets.key && !refetchedFacets.key) {
        return false;
    }
    if (originalFacets.locator && !refetchedFacets.locator) {
        return false;
    }
    return true;
};
// HB-982 addendum 11: the deep copy carries a depth cap and a
// total node/byte budget, checked between element reads — a
// deeply nested or flat-huge stored message used to recurse
// into a raw RangeError (or materialise whole) instead of
// failing with the store's structured verdict. Bounds mirror
// the content snapshot's (services/content.ts).
const MAX_COPY_DEPTH = 64;
const MAX_COPY_NODES = 16_384;
const MAX_COPY_BYTES = 16 * 1024 * 1024;
const chargeCopy = (budget, nodes, bytes) => {
    // HB-676 addendum 111: a non-finite or negative charge
    // poisons the budget itself — NaN made every later cap
    // comparison false, and a negative charge minted credit
    // against the bound. The charge is refused at the
    // budget, whatever pin produced it.
    if (!Number.isFinite(nodes) || nodes < 0 || !Number.isFinite(bytes) || bytes < 0) {
        fail('recent-store-invalid-message', 'the stored message carries an unreadable copy size');
    }
    budget.nodes += nodes;
    budget.bytes += bytes;
    if (budget.nodes > MAX_COPY_NODES || budget.bytes > MAX_COPY_BYTES) {
        fail('recent-store-invalid-message', 'the stored message exceeds the recent-store copy bound');
    }
};
/** Deep-copy plain message data (records, arrays, byte fields); other values pass through. */
const copyMessageData = (value, seen = new WeakMap(), depth = 0, budget = { nodes: 0, bytes: 0 }) => {
    chargeCopy(budget, 1, typeof value === 'string' ? value.length : 0);
    if (isBytes(value)) {
        const byteLength = trueByteLength(value);
        if (byteLength < 0) {
            fail('recent-store-invalid-message', 'the stored message carries an unmeasurable byte field');
        }
        chargeCopy(budget, 0, byteLength);
        try {
            return new Uint8Array(value);
        }
        catch {
            return fail('recent-store-invalid-message', 'the stored message byte field could not be copied');
        }
    }
    if (value === null || typeof value !== 'object') {
        return value;
    }
    if (depth > MAX_COPY_DEPTH) {
        fail('recent-store-invalid-message', 'the stored message nesting exceeds the recent-store copy bound');
    }
    const existing = seen.get(value);
    if (existing !== undefined) {
        return existing;
    }
    // HB-1004 addendum 217: the shape probe is guarded — a
    // revoked byte field or array names an unreadable stored
    // message, refused structured like an accessor throw.
    let valueIsArray = false;
    try {
        valueIsArray = Array.isArray(value);
    }
    catch {
        return fail('recent-store-invalid-message', 'the stored message could not be read (an accessor threw)');
    }
    if (valueIsArray) {
        // Refuse on the pinned length before reading elements:
        // a flat array past the remaining node budget is not
        // materialised element by element first.
        // HB-1004 addendum 152: the length pin is guarded — a
        // Proxy array whose length trap throws escaped raw.
        let pinnedLength;
        try {
            pinnedLength = value.length;
        }
        catch {
            return fail('recent-store-invalid-message', 'the stored message could not be read (an accessor threw)');
        }
        // HB-676 addendum 111: the pinned length is judged
        // before it is charged — a length trap answering a
        // non-number or a negative count slipped past the
        // cap comparison and poisoned the budget for the
        // rest of the copy, letting an unbounded structure
        // in behind it.
        if (!Number.isSafeInteger(pinnedLength) || pinnedLength < 0) {
            return fail('recent-store-invalid-message', 'the stored message carries an unreadable array length');
        }
        chargeCopy(budget, pinnedLength, 0);
        const copy = [];
        seen.set(value, copy);
        for (let index = 0; index < pinnedLength; index += 1) {
            let element;
            try {
                element = value[index];
            }
            catch {
                fail('recent-store-invalid-message', 'the stored message could not be read (an accessor threw)');
            }
            copy.push(copyMessageData(element, seen, depth + 1, budget));
        }
        return copy;
    }
    if (isRecord(value)) {
        const copy = {};
        seen.set(value, copy);
        // Keys first, then one value read per key with the
        // budget checked between reads: Object.entries would
        // read every getter before the first charge could refuse.
        // HB-1004 addendum 152: the key enumeration is guarded —
        // a Proxy content whose ownKeys trap throws escaped raw
        // from remember instead of this verdict.
        let fields;
        try {
            fields = Object.keys(value);
        }
        catch {
            return fail('recent-store-invalid-message', 'the stored message could not be read (an accessor threw)');
        }
        for (const field of fields) {
            chargeCopy(budget, 0, field.length);
            let fieldValue;
            try {
                fieldValue = value[field];
            }
            catch {
                fail('recent-store-invalid-message', 'the stored message could not be read (an accessor threw)');
            }
            // HB-507 addendum 4: defineProperty, not
            // assignment — an own '__proto__' key (the
            // shape JSON.parse produces from peer/store
            // content) assigned with copy[field] = set
            // the copy's prototype instead of landing
            // as an own property, so the key silently
            // vanished from the remembered message and
            // from every copy get() handed back.
            Object.defineProperty(copy, field, {
                value: copyMessageData(fieldValue, seen, depth + 1, budget),
                enumerable: true,
                writable: true,
                configurable: true
            });
        }
        return copy;
    }
    return value;
};
const DEFAULT_RECENT_CAPACITY = 3000;
const DEFAULT_RECENT_TTL_MS = 24 * 60 * 60 * 1000;
// HB-975 addendum 49: the store's bounds carry ceilings, not
// just floors — capacity: 1e12 was accepted, leaving a
// credential-bearing collection effectively unbounded
// (invariant A). 100.000 entries is far past the recorded
// 3000 default; a year of TTL is past any recovery window.
const MAX_RECENT_CAPACITY = 100_000;
/** HB-982 addendum 181: default aggregate byte budget; the ceiling mirrors the send queue's retained-byte bound class. */
const DEFAULT_RECENT_MAX_BYTES = 32 * 1024 * 1024;
const MAX_RECENT_MAX_BYTES = 256 * 1024 * 1024;
/**
 * HB-982 addendum 181: retained-byte estimate of one stored
 * copy — strings charge their length, byte fields their
 * true length, every other node a fixed overhead (the send
 * queue's charging, fix1298). Copies are plain bounded
 * data, so the walk terminates; shared references charge
 * once.
 */
const recentEntryBytesOf = (message) => {
    let total = 0;
    const seen = new Set();
    const walk = (value) => {
        if (typeof value === 'string') {
            total += value.length + 16;
            return;
        }
        if (value === null || typeof value !== 'object') {
            total += 16;
            return;
        }
        if (seen.has(value)) {
            return;
        }
        seen.add(value);
        total += 16;
        if (isBytes(value)) {
            const byteLength = trueByteLength(value);
            total += byteLength > 0 ? byteLength : 0;
            return;
        }
        try {
            if (Array.isArray(value)) {
                for (const item of value) {
                    walk(item);
                }
            }
            else {
                for (const item of Object.values(value)) {
                    walk(item);
                }
            }
        }
        catch {
            // A copy that cannot be walked charges what was measured before the throw.
        }
    };
    walk(message);
    return total;
};
const MAX_RECENT_TTL_MS = 366 * 24 * 60 * 60 * 1000;
/**
 * Recent-message LRU store (D-1709-A): the credential-recovery
 * source for view-once downloads. Bounded by capacity with
 * least-recently-used eviction and a per-entry TTL, both checked
 * lazily on access — the store owns no timers or listeners, and
 * `dispose()` empties it (invariant A). One instance, no
 * module-level state.
 */
class RecentMessageStore {
    entries = new Map();
    /** HB-982 addendum 181: the running aggregate the byte budget judges. */
    retainedBytesTotal = 0;
    maxBytes;
    capacity;
    ttlMs;
    now;
    /** HB-631 addendum 7: the dispose latch — dispose() used to only clear, so the credential store refilled and served again. */
    disposed = false;
    /**
     * HB-631 addendum 18: the store generation. The
     * latch refuses a remember STARTED after dispose,
     * but a remember whose clock (or message getter)
     * reentrantly disposed and restarted the store
     * landed its entry in the new lifecycle —
     * credentials dispose meant to destroy resurrected
     * after start(). remember pins the generation and
     * re-checks it after every reentrant read, before
     * the entry is installed.
     */
    generation = 0;
    constructor(options = {}) {
        if (options === null || typeof options !== 'object' || isArrayValue(options) || hasDefinitiveRefusal(options)) {
            fail('recent-store-invalid-options', 'RecentMessageStore options must be an object when supplied');
        }
        rejectUnknownViewOnceKeys(options, RECENT_STORE_OPTION_KEYS, 'RecentMessageStore options', 'recent-store-invalid-options');
        // HB-1004 addendum 130: the option reads are guarded — a
        // throwing capacity getter escaped raw from the
        // constructor.
        let capacityInput;
        let ttlMsInput;
        let nowInput;
        let maxBytesInput;
        try {
            capacityInput = options.capacity;
            ttlMsInput = options.ttlMs;
            nowInput = options.now;
            maxBytesInput = options.maxBytes;
        }
        catch {
            fail('recent-store-invalid-options', 'RecentMessageStore options could not be read');
        }
        // HB-975 addendum 95 (fix1955): only an absent bound
        // defaults — a present null is a host config error
        // and enters the same validation as any other value
        // instead of silently taking the full default.
        const capacity = capacityInput === undefined ? DEFAULT_RECENT_CAPACITY : capacityInput;
        if (!Number.isInteger(capacity) || capacity <= 0 || capacity > MAX_RECENT_CAPACITY) {
            fail('recent-store-invalid-options', `RecentMessageStore capacity must be a positive integer of at most ${MAX_RECENT_CAPACITY}`, { capacity: echoNumericOption(capacity) });
        }
        const ttlMs = ttlMsInput === undefined ? DEFAULT_RECENT_TTL_MS : ttlMsInput;
        if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > MAX_RECENT_TTL_MS) {
            fail('recent-store-invalid-options', `RecentMessageStore ttlMs must be a positive finite number of milliseconds of at most ${MAX_RECENT_TTL_MS}`, { ttlMs: echoNumericOption(ttlMs) });
        }
        // HB-1004 addendum 315: a revoked clock passed the
        // typeof gate and only failed at first remember —
        // the construction verdict takes the liveness
        // probe; a live clock that throws or leaves the
        // epoch domain keeps the clockNow call-site verdict.
        if (nowInput !== undefined && (typeof nowInput !== 'function' || !isLiveCallable(nowInput) || hasDefinitiveRefusal(nowInput))) {
            fail('recent-store-invalid-options', 'RecentMessageStore now must be a function when supplied');
        }
        // HB-982 addendum 181: the byte budget takes the
        // capacity discipline — only an absent budget
        // defaults, and a present one must sit inside the
        // written ceiling.
        const maxBytes = maxBytesInput === undefined ? DEFAULT_RECENT_MAX_BYTES : maxBytesInput;
        if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > MAX_RECENT_MAX_BYTES) {
            fail('recent-store-invalid-options', `RecentMessageStore maxBytes must be a positive safe integer of at most ${MAX_RECENT_MAX_BYTES}`, { maxBytes: echoNumericOption(maxBytes) });
        }
        this.capacity = capacity;
        this.maxBytes = maxBytes;
        this.ttlMs = ttlMs;
        // HB-775 addendum 20 (fix1829): bind the clock to the
        // options object that carried it, as getMessage above.
        let boundNow = Date.now;
        try {
            boundNow = nowInput === undefined ? Date.now : nowInput.bind(options);
        }
        catch {
            fail('recent-store-invalid-options', 'RecentMessageStore now could not be bound to its options');
        }
        this.now = boundNow;
    }
    /**
     * The injected clock, hardened (HB-676 addendum 8): the
     * constructor can only typeof-check the clock — one that throws
     * when CALLED must surface as a structured error at the call
     * site, never as the raw host throw.
     */
    clockNow() {
        let value;
        try {
            value = this.now();
        }
        catch (error) {
            return fail('recent-store-clock-failed', 'the RecentMessageStore clock threw when called', {
                reason: (0, errors_js_1.safeErrorMessage)(error)
            });
        }
        // HB-676 addendum 21: a non-finite reading is a broken
        // clock, fail-closed like a throwing one — storedAt=NaN
        // made every TTL comparison false, so the entry (and
        // its view-once credentials) never expired.
        if (!Number.isFinite(value)) {
            return fail('recent-store-clock-failed', 'the RecentMessageStore clock returned a non-finite reading', {
                reason: String(value)
            });
        }
        // HB-974 addendum 40: a finite reading outside the
        // epoch-ms domain is the same broken clock — storedAt
        // past the domain pinned the entry (and its view-once
        // credentials) beyond any TTL a recovered wall clock
        // could reach. Fail closed like the non-finite case.
        if (value < 0 || value > MAX_EPOCH_MS) {
            return fail('recent-store-clock-failed', 'the RecentMessageStore clock returned a reading outside the epoch-ms domain', {
                reason: String(value)
            });
        }
        return value;
    }
    /** Remember a stored message, refreshing its recency. The message shape is validated at this boundary. `pinnedEnvelope` (HB-1004 addendum 305) is the caller's one-read envelope verdict — a version, or null for pinned-unmarked; when supplied, the stored copy carries that mark instead of whatever a second read of the envelope answers. */
    remember(message, pinnedIdentity, pinnedEnvelope) {
        if (this.disposed) {
            fail('recent-store-disposed', 'this RecentMessageStore has been disposed');
        }
        // HB-631 addendum 18: pin the generation before
        // any host-code read (identity getters, the copy,
        // the clock) can reenter dispose/start.
        const generation = this.generation;
        // HB-1004 addenda 8 + 38: snapshot id/chatId/content
        // exactly once, key the entry from the snapshot, and
        // store a deep copy. Re-reading id/chatId for the key
        // let a getter retarget the entry onto another
        // message's key; storing the caller's object let later
        // mutation poison the recovery copy under its old key.
        // HB-1004 addendum 152: the snapshot reads are guarded —
        // a throwing id getter escaped raw from this public
        // store instead of its structured verdict.
        // HB-1004 addendum 179: a caller-pinned identity keys
        // the entry — the downloader's eviction lookup already
        // judged that identity, and re-reading it here let a
        // flipping getter store under a different one. The
        // pinned pair still passes the shape validation below.
        let id;
        let chatId;
        let content;
        try {
            id = pinnedIdentity !== undefined ? pinnedIdentity.id : isRecord(message) ? message.id : undefined;
            chatId = pinnedIdentity !== undefined ? pinnedIdentity.chatId : isRecord(message) ? message.chatId : undefined;
            content = isRecord(message) ? message.content : undefined;
        }
        catch {
            fail('recent-store-invalid-message', 'RecentMessageStore.remember requires a stored message with id, chatId and content');
        }
        if (typeof id !== 'string' ||
            id.length === 0 ||
            // HB-982 addendum 172: the identity caps every
            // sibling surface enforces (id ≤1024, chat
            // ≤256) — an uncapped wire id was retained
            // whole as a Map key and in the stored copy,
            // so the entry bound held count, never bytes.
            id.length > 1024 ||
            CONTROL_OR_SPACE.test(id) ||
            typeof chatId !== 'string' ||
            chatId.length === 0 ||
            chatId.length > 256 ||
            CONTROL_OR_SPACE.test(chatId) ||
            !isRecord(content)) {
            fail('recent-store-invalid-message', 'RecentMessageStore.remember requires a stored message with id, chatId and content');
        }
        // fix2237 (HB-631 addendum 36): a record, content,
        // media slot, or credential bytes carrying a
        // definitive refusal field states its own failure —
        // the deep copy below would shed the bytes' field
        // and store the copy as view-once credentials, so
        // the judgement stands before any copy or store
        // write, with the invalid-message verdict an
        // error-only record already earns. Nothing is
        // stored, and a held good copy is untouched.
        if (hasDefinitiveRefusal(message) ||
            hasDefinitiveRefusal(content) ||
            mediaCandidatesOfContent(content).some((candidate) => candidate.snapshot.definitive)) {
            fail('recent-store-invalid-message', 'RecentMessageStore.remember refuses a message carrying a definitive refusal');
        }
        const copy = copyMessageData(message);
        copy.id = id;
        copy.chatId = chatId;
        copy.content = copyMessageData(content);
        // HB-1004 addendum 305: the pinned envelope verdict
        // overwrites the copy's own envelope read (see
        // rememberIfUseful) — a version pin stamps it, a
        // pinned-unmarked verdict removes a version the
        // copy's second read invented.
        if (pinnedEnvelope !== undefined) {
            if (pinnedEnvelope === null) {
                if (VIEW_ONCE_VERSIONS.includes(copy.viewOnce)) {
                    delete copy.viewOnce;
                }
            }
            else {
                copy.viewOnce = pinnedEnvelope;
            }
        }
        // HB-676 addendum 21: read the clock BEFORE deleting
        // the old entry — a remember that fails on the clock
        // must not destroy the good copy already held.
        const storedAt = this.clockNow();
        // HB-631 addendum 18: the reads above are host code
        // — a clock or getter that disposed (and possibly
        // restarted) the store mid-remember must not let
        // this entry land in the new lifecycle.
        if (this.disposed || generation !== this.generation) {
            fail('recent-store-disposed', 'this RecentMessageStore has been disposed');
        }
        const key = RecentMessageStore.keyOf(chatId, id);
        this.dropEntry(key);
        const entryBytes = recentEntryBytesOf(copy);
        this.retainedBytesTotal += entryBytes;
        this.entries.set(key, { message: copy, storedAt, bytes: entryBytes });
        // HB-676 addendum 119: the prune runs on the same
        // clock reading that stamped the entry — a second
        // reading that threw left the entry installed past
        // capacity behind a clock-failed verdict.
        this.prune(storedAt);
    }
    /** The remembered copy of a message, or undefined when absent or past its TTL. A hit refreshes recency. */
    get(chatId, id) {
        // HB-1004 addendum 181: a non-string identity names no
        // entry — feeding it to the key template threw raw for
        // a Symbol and coerced a number into another identity's
        // key. remember() validates its boundary; get() now
        // refuses wrong-typed lookups the same quiet way.
        if (typeof chatId !== 'string' || typeof id !== 'string' || this.disposed) {
            return undefined;
        }
        // HB-982 addendum 172: an over-cap identity names
        // no entry (remember refuses it) — answer without
        // building a giant lookup key.
        if (id.length > 1024 || chatId.length > 256) {
            return undefined;
        }
        const key = RecentMessageStore.keyOf(chatId, id);
        const entry = this.entries.get(key);
        if (entry === undefined) {
            return undefined;
        }
        const nowMs = this.clockNow();
        // HB-631 addendum 28 (fix1510): the clock is host
        // code — it can reenter dispose/clear/remember
        // before answering. Acting on the pre-clock
        // snapshot resurrected an entry dispose meant to
        // destroy, overwrote a replacement remembered
        // during the reading, or dropped that fresh
        // replacement under the stale entry's expiry
        // verdict. The expiry verdict below judges the
        // snapshot against this reading, but every
        // action on the map — the drop, the recency
        // refresh — applies only to the entry the map
        // holds NOW: a disposed store holds nothing, a
        // cleared slot stays empty, and a replacement
        // survives a verdict that was never its own.
        if (this.disposed) {
            return undefined;
        }
        // HB-974 addendum 49: a negative age (the entry
        // was stamped ahead of the recovered clock) is
        // stale, not fresh — it used to satisfy the TTL
        // test until the stamp's own year arrived,
        // retaining view-once credentials for decades.
        const ageMs = nowMs - entry.storedAt;
        if (ageMs < 0 || ageMs > this.ttlMs) {
            if (this.entries.get(key) === entry) {
                this.dropEntry(key);
            }
            return undefined;
        }
        const current = this.entries.get(key);
        if (current === undefined) {
            return undefined;
        }
        this.entries.delete(key);
        this.entries.set(key, current);
        // HB-1004 addendum 8: hand out a copy, so a consumer's
        // mutation cannot poison the stored recovery copy.
        return copyMessageData(current.message);
    }
    get size() {
        return this.entries.size;
    }
    clear() {
        this.entries.clear();
        this.retainedBytesTotal = 0;
    }
    /** HB-982 addendum 181: drop one entry and release its byte charge. */
    dropEntry(key) {
        const entry = this.entries.get(key);
        if (entry !== undefined) {
            this.entries.delete(key);
            this.retainedBytesTotal -= entry.bytes;
        }
    }
    /**
     * HB-631 addendum 7: dispose empties AND latches —
     * the store holds view-once credentials, so a host
     * disposing it to destroy them (logout, session
     * teardown) must not find it refilled by the next
     * remember. clear() stays the plain emptying.
     */
    dispose() {
        this.disposed = true;
        this.generation += 1;
        this.clear();
    }
    /** Revive a disposed store for explicit reuse. */
    start() {
        // HB-631 addendum 18: only a revive moves the
        // generation — a redundant start must not kill a
        // remember legitimately in flight.
        if (!this.disposed) {
            return;
        }
        this.disposed = false;
        this.generation += 1;
    }
    prune(now) {
        for (const [key, entry] of this.entries) {
            const ageMs = now - entry.storedAt;
            if (ageMs < 0 || ageMs > this.ttlMs) {
                this.dropEntry(key);
            }
        }
        // HB-982 addendum 181: evict least-recently-used
        // entries until both the capacity and the byte
        // budget hold; the newest entry is always retained.
        while (this.entries.size > this.capacity ||
            (this.retainedBytesTotal > this.maxBytes && this.entries.size > 1)) {
            const oldest = this.entries.keys().next();
            if (oldest.done) {
                break;
            }
            this.dropEntry(oldest.value);
        }
    }
    static keyOf(chatId, id) {
        return `${chatId}\n${id}`;
    }
}
exports.RecentMessageStore = RecentMessageStore;
/**
 * Recover a view-once message from raw message-proto bytes
 * (D-1709-A): the bytes are decoded with this tree's own message
 * parser — which already unwraps the view-once and
 * deviceSentMessage envelopes — and a stored message is rebuilt
 * when the decoded content is view-once media. Bytes that do not
 * decode, or decode to something that is not view-once media,
 * recover nothing and yield undefined.
 */
const extractViewOnceFromRawMessage = (rawBytes, base) => {
    if (!isBytes(rawBytes) || trueByteLength(rawBytes) <= 0) {
        return undefined;
    }
    // fix2290 (HB-631 addendum 37): raw bytes or a base
    // record carrying a definitive refusal field state
    // their own failure — the lawful view-once material
    // beside it must not recover credentials, the undefined
    // verdict error-only input already earns. The judgement
    // stands before the parse copy would shed the field.
    if (hasDefinitiveRefusal(rawBytes) || hasDefinitiveRefusal(base)) {
        return undefined;
    }
    // HB-1004 addendum 38: snapshot the base fields exactly
    // once — validating id/chatId and then re-reading them
    // for the recovered message let a getter substitute a
    // non-string id after the check.
    let baseId;
    let baseChatId;
    let baseFrom;
    let baseFromMe;
    let baseTimestamp;
    try {
        baseId = isRecord(base) ? base.id : undefined;
        baseChatId = isRecord(base) ? base.chatId : undefined;
        baseFrom = isRecord(base) ? base.from : undefined;
        baseFromMe = isRecord(base) ? base.fromMe : undefined;
        baseTimestamp = isRecord(base) ? base.timestamp : undefined;
    }
    catch {
        return undefined;
    }
    // HB-1018 addendum 84: an empty or control/space-bearing
    // base identity is no identity — it used to recover a
    // message the recent store then refused with its own
    // layer's code, instead of this extract yielding
    // undefined for an unusable base like every other
    // unusable input here.
    // HB-1018 addendum 125: the identity length caps join
    // the same verdict — an over-cap id/chatId recovered
    // here was refused by the store's remember, so the
    // credential recovery this extract exists for was
    // silently lost while the direct download still
    // resolved. The caps mirror the store's (id ≤1024,
    // chat ≤256).
    if (typeof baseId !== 'string' ||
        baseId.length === 0 ||
        baseId.length > 1024 ||
        CONTROL_OR_SPACE.test(baseId) ||
        typeof baseChatId !== 'string' ||
        baseChatId.length === 0 ||
        baseChatId.length > 256 ||
        CONTROL_OR_SPACE.test(baseChatId)) {
        return undefined;
    }
    let parsed;
    try {
        parsed = (0, message_proto_js_1.parseMessageProto)(rawBytes);
    }
    catch {
        return undefined;
    }
    // HB-1018 addendum 89: `from` is an identity too — a
    // control-bearing or overlong one used to ride into the
    // recovered message verbatim (and past the store's copy
    // budget it made the raw download refuse valid bytes).
    // It sanitises like the identities above, to '' when
    // unusable; the timestamp must be a non-negative safe
    // integer, else 0.
    const recovered = {
        id: baseId,
        chatId: baseChatId,
        from: typeof baseFrom === 'string' && baseFrom.length <= MAX_RAW_BASE_FROM_LENGTH && !CONTROL_OR_SPACE.test(baseFrom) ? baseFrom : '',
        fromMe: baseFromMe === true,
        // HB-974 addendum 49: a base timestamp past the
        // epoch-ms domain is unusable like a negative
        // one — it used to ride into the recovered
        // message at the 2100 ceiling.
        timestamp: typeof baseTimestamp === 'number' && Number.isSafeInteger(baseTimestamp) && baseTimestamp >= 0 && baseTimestamp <= MAX_EPOCH_MS
            ? baseTimestamp
            : 0,
        content: parsed.content,
        ...(parsed.viewOnce !== undefined ? { viewOnce: parsed.viewOnce } : {})
    };
    const found = mediaOf(recovered);
    if (found === undefined || !isMarkedViewOnce(recovered, found)) {
        return undefined;
    }
    return recovered;
};
exports.extractViewOnceFromRawMessage = extractViewOnceFromRawMessage;
/** Recorded one-call surface: download a view-once message's media through a download port. */
const downloadViewOnce = (download, message, quoted) => new ViewOnceDownloader(download).downloadViewOnce(message, quoted);
exports.downloadViewOnce = downloadViewOnce;
//# sourceMappingURL=view-once-download.js.map