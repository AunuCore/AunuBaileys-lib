"use strict";
// Chat domain service: per-chat modifications ride the app-state
// patcher, so every method here is keys-gated by construction — without
// app-state keys the patcher throws 'service/requires-app-state-keys'
// and nothing is fabricated.
//
// Direct-chat theme: the wire shape for this feature rides the
// message relay pipeline as a protocol message (a theme setting
// payload, D-1698-B), which the SessionPort contract does not
// expose — this layer has no relay. The three legacy theme methods
// therefore still throw 'service/unsupported'; the recorded shape
// itself is available as a content value via
// buildDirectChatThemeContent below, which a host sends through the
// messages service like any other content.
Object.defineProperty(exports, "__esModule", { value: true });
exports.ChatsService = void 0;
const identity_js_1 = require("../identity/identity.js");
const jid_js_1 = require("../kernel/codec/jid.js");
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const thenable_js_1 = require("../kernel/thenable.js");
const proto_js_1 = require("../kernel/session/proto.js");
const appstate_js_1 = require("./appstate.js");
const interop_js_1 = require("./interop.js");
const message_proto_js_1 = require("./message-proto.js");
const iq_js_1 = require("./iq.js");
// HB-1004 addenda 232/233: function verdicts and
// catch-block classifications must survive a revoked
// Proxy — `instanceof` runs the proxy's getPrototypeOf
// trap, which throws a raw TypeError once the proxy is
// revoked, and typeof answers 'function' for a revoked
// callable whose bind then throws raw. A value that
// cannot answer its own shape is simply not that shape:
// false here lets every site's structured refusal speak
// instead of the raw throw. (The Array.isArray twin is
// isArrayValue below, addendum 216.)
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
const isLiveCallable = (value) => {
    try {
        Object.getPrototypeOf(value);
        return true;
    }
    catch {
        return false;
    }
};
const textEncoder = new TextEncoder();
// HB-1004 addendum 216: Array.isArray itself throws on a revoked
// proxy; the shape probes are guarded so a revoked host value
// takes the site's structured refusal instead of a raw TypeError.
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return false;
    }
};
const isRecordValue = (value) => {
    try {
        return typeof value === 'object' && value !== null && !isArrayValue(value);
    }
    catch {
        return false;
    }
};
/**
 * HB-795 addendum 29: one chat identity, several spellings
 * (device suffix, leading zeros) — the favorites dedupe keyed on
 * the verbatim string patched and emitted the same chat twice.
 * The canonical spelling drops the device and the leading zeros
 * (per hyphen segment for group ids).
 *
 * HB-858 addendum 2: the spelling helper forwarded anything the
 * identifier guard let through — 'abc', '123@evil.example' and
 * the bare server address '@g.us' all indexed a ghost patch and
 * emitted as a success. The chat id is now bound at this one
 * choke point to a recorded chat domain (the messages layer's
 * chat-address binding: user, group, channel, broadcast and
 * interop forms) with a canonical decimal userpart: each
 * segment canonicalises (leading zeros dropped) and must then
 * fit the canonical segment shape, at most 32 digits. A bare
 * digit string keys as its phone-number chat, like the
 * presence target binding. Anything else names no chat and
 * refuses before any patch is built.
 */
const CANONICAL_CHAT_SEGMENT = /^(?:0|[1-9][0-9]{0,31})$/;
const canonicalChatSegment = (segment) => {
    if (!/^\d+$/.test(segment)) {
        return undefined;
    }
    const canonical = segment.replace(/^0+(?=\d)/, '');
    return CANONICAL_CHAT_SEGMENT.test(canonical) ? canonical : undefined;
};
const canonicalChatId = (value) => {
    const refuse = () => {
        throw new errors_js_1.KernelError('service/invalid-request', 'a chat id must be a recorded chat address with a canonical decimal userpart', {});
    };
    // The recorded interop string form carries its integrator
    // prefix ahead of the user part; classifyAddress folds it
    // into 'other', so it binds through its own parse.
    const interop = (0, interop_js_1.parseInteropJid)(value);
    if (interop !== undefined) {
        const user = canonicalChatSegment(interop.user);
        return user === undefined ? refuse() : `${interop.integrator}-${user}@${interop.server}`;
    }
    const parsed = (0, jid_js_1.parseJid)(value);
    if (parsed === undefined) {
        // A bare digit string is the phone-number chat.
        const bare = canonicalChatSegment(value);
        return bare === undefined ? refuse() : `${bare}@s.whatsapp.net`;
    }
    const segments = parsed.user.split('-');
    switch ((0, identity_js_1.classifyAddress)(value)) {
        case 'user-pn':
        case 'user-lid':
        case 'newsletter': {
            const user = segments.length === 1 ? canonicalChatSegment(segments[0]) : undefined;
            return user === undefined ? refuse() : `${user}@${parsed.server}`;
        }
        case 'group': {
            if (segments.length > 2) {
                return refuse();
            }
            const canonical = segments.map(canonicalChatSegment);
            return canonical.some((segment) => segment === undefined) ? refuse() : `${canonical.join('-')}@g.us`;
        }
        case 'broadcast': {
            // The one named broadcast is `status`; a broadcast
            // list id is decimal.
            if (parsed.user === 'status') {
                return 'status@broadcast';
            }
            const user = segments.length === 1 ? canonicalChatSegment(segments[0]) : undefined;
            return user === undefined ? refuse() : `${user}@broadcast`;
        }
        default:
            return refuse();
    }
};
/**
 * HB-1047: the star index names a message key (chat, id,
 * fromMe, participant) — for a group message the
 * participant is its sender, and the slot used to be
 * hard-coded '0', so a group star patched a key that does
 * not exist and never landed on other devices. The
 * participant binds like every outbound user slot: a bare
 * digit string keys as its phone-number address, a device
 * suffix and leading zeros drop, and a non-user or
 * non-digit address names no sender.
 */
const canonicalStarParticipant = (value) => {
    const parsed = (0, jid_js_1.parseJid)(value);
    if (parsed === undefined) {
        const bare = canonicalChatSegment(value);
        if (bare !== undefined) {
            return `${bare}@s.whatsapp.net`;
        }
        throw new errors_js_1.KernelError('service/invalid-request', 'chatModify star.participant must be a user jid', {});
    }
    const kind = (0, identity_js_1.classifyAddress)(value);
    const user = canonicalChatSegment(parsed.user);
    if ((kind !== 'user-pn' && kind !== 'user-lid') || user === undefined) {
        throw new errors_js_1.KernelError('service/invalid-request', 'chatModify star.participant must be a user jid', {});
    }
    return `${user}@${parsed.server}`;
};
/**
 * HB-729 add. 1 / HB-754: a present modification key must carry a real
 * boolean. A wrong-typed truthy value ('false') used to coerce into
 * the opposite wire action, and an explicit undefined used to count
 * as present and apply the falsy action; both are refused here.
 */
/**
 * HB-1018 addendum 9: an identifier carrying whitespace names
 * nothing — the length-only star guard indexed an app-state patch
 * by message id ' ' and reported success.
 */
const reqNonBlankId = (value, message) => {
    // HB-1018 addendum 24 / HB-982 addendum 17: control bytes and
    // overlong ids name nothing either (shared predicate).
    if (!(0, iq_js_1.isCleanIdentifier)(value)) {
        throw new errors_js_1.KernelError('service/invalid-request', message, {});
    }
    return value;
};
const requireBoolean = (value, field) => {
    if (typeof value !== 'boolean') {
        throw new errors_js_1.KernelError('service/invalid-request', `chatModify ${field} must be a boolean when present`, {});
    }
    return value;
};
/** One favorites patch carries at most this many chat entries. */
const MAX_FAVORITES_PER_PATCH = 256;
/** Total favorites bound per call (HB-982 addendum 66): sixteen patches at most, so one call's wire work stays bounded however the per-patch batching slices it. */
const MAX_FAVORITES_TOTAL = MAX_FAVORITES_PER_PATCH * 16;
/** Longest relative mute muteChatFor accepts (366 days, a local bound on caller arithmetic). */
const MAX_MUTE_DURATION_SECONDS = 31_622_400;
/**
 * HB-897 addendum 7: a mute end is an epoch-seconds stamp,
 * and the emit carries it as muteEnd — a safe integer past
 * the representable Date range (8,640,000,000,000 seconds)
 * departed on the wire and surfaced as a mute end no host
 * Date can hold. The stamp takes the tree's epoch ceiling.
 */
const MAX_MUTE_END_SECONDS = 8_640_000_000_000;
/**
 * HB-1004 add. 49: snapshot the theme input field by field, each
 * read exactly once, before validation — the validated content
 * used to alias the caller's object, so mutating the input after
 * the build rewrote the content (a valid theme could turn invalid,
 * or silently change, between build and send). Byte fields are
 * copied. A malformed shape passes through untouched so the shared
 * builder still raises its own structured error for it.
 */
/**
 * HB-729 addendum 15: an unrecognised theme key (a
 * typo'd 'colourSchemeId') was dropped by the snapshot
 * below while the recognised fields built and the call
 * resolved as a success — the addendum 11/13 typo class
 * on the theme surface. Refuse keys outside the recorded
 * theme/wallpaper sets up front, before any build.
 */
const CHAT_THEME_KEYS = new Set(['settingTimestampMs', 'clearTheme', 'colorSchemeId', 'wallpaper']);
const CHAT_THEME_WALLPAPER_KEYS = new Set([
    'kind',
    'isDoodleEnabled',
    'backgroundLightArgb',
    'backgroundDarkArgb',
    'doodleLightArgb',
    'doodleDarkArgb',
    'stockImageId',
    'animatedWallpaperId',
    'dimLevel',
    'directPath',
    'mediaKey',
    'fileEncSha256',
    'fileSha256'
]);
const rejectUnknownThemeKeys = (record, known, what) => {
    let keys;
    try {
        keys = Object.keys(record);
    }
    catch {
        throw new errors_js_1.KernelError('service/invalid-request', `${what} could not be read`, {});
    }
    for (const key of keys) {
        if (!known.has(key)) {
            throw new errors_js_1.KernelError('service/invalid-request', `${what} received an unrecognised key: ${key}`, { key });
        }
    }
};
const copyChatThemeInput = (input) => {
    if (typeof input !== 'object' || input === null) {
        return input;
    }
    const record = input;
    rejectUnknownThemeKeys(record, CHAT_THEME_KEYS, 'chat theme input');
    // HB-1004 addendum 123: a throwing theme getter is the
    // structured invalid-request verdict, never a raw escape.
    let settingTimestampMs;
    let clearTheme;
    let colorSchemeId;
    let wallpaperRaw;
    try {
        settingTimestampMs = record['settingTimestampMs'];
        clearTheme = record['clearTheme'];
        colorSchemeId = record['colorSchemeId'];
        wallpaperRaw = record['wallpaper'];
    }
    catch {
        throw new errors_js_1.KernelError('service/invalid-request', 'chat theme input could not be read', {});
    }
    const snapshot = {};
    if (settingTimestampMs !== undefined) {
        snapshot['settingTimestampMs'] = settingTimestampMs;
    }
    if (clearTheme !== undefined) {
        snapshot['clearTheme'] = clearTheme;
    }
    if (colorSchemeId !== undefined) {
        snapshot['colorSchemeId'] = colorSchemeId;
    }
    if (wallpaperRaw !== undefined) {
        snapshot['wallpaper'] = isRecordValue(wallpaperRaw) ? copyChatThemeWallpaper(wallpaperRaw) : wallpaperRaw;
    }
    return snapshot;
};
const copyChatThemeWallpaper = (record) => {
    rejectUnknownThemeKeys(record, CHAT_THEME_WALLPAPER_KEYS, 'chat theme wallpaper');
    const snapshot = {};
    for (const field of [
        'kind',
        'isDoodleEnabled',
        'backgroundLightArgb',
        'backgroundDarkArgb',
        'doodleLightArgb',
        'doodleDarkArgb',
        'stockImageId',
        'animatedWallpaperId',
        'dimLevel',
        'directPath'
    ]) {
        // HB-1004 addendum 123: same guarded read per wallpaper field.
        let value;
        try {
            value = record[field];
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'chat theme wallpaper could not be read', {});
        }
        if (value !== undefined) {
            snapshot[field] = value;
        }
    }
    for (const field of ['mediaKey', 'fileEncSha256', 'fileSha256']) {
        let value;
        try {
            value = record[field];
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'chat theme wallpaper could not be read', {});
        }
        if (value !== undefined) {
            // HB-1004 addendum 151: new Uint8Array(value) on
            // a Proxy-wrapped view threw a raw TypeError out
            // of the snapshot, outside the per-field guard.
            // The intrinsic copy measures the view itself
            // (an unmeasurable view copies as empty, which
            // the shared builder then refuses structurally).
            snapshot[field] = isByteArray(value) ? (0, safe_render_js_1.copyIntrinsicBytes)(value) : value;
        }
    }
    return snapshot;
};
class ChatsService {
    bus;
    name = 'chats';
    patcher;
    /**
     * HB-1004 addendum 200: the bus emit slot, snapshotted
     * and bound at construction (the addendum 187 shape) —
     * every emit site read `this.bus?.emit` live, so an
     * emit getter turning hostile after construction threw
     * raw after the patch had already landed.
     */
    busEmit;
    /**
     * HB-631 addendum 4: the disposed latch. dispose() was a
     * no-op — patches still departed and emits still published
     * from a disposed service, and the patcher this service
     * owns was never disposed, so its queued patches sent
     * after teardown. Only an owned patcher is disposed here;
     * a host-injected patcher stays the host's lifecycle.
     */
    disposedFlag = false;
    ownsPatcher;
    assertLive() {
        if (this.disposedFlag) {
            throw new errors_js_1.KernelError('service/disposed', 'the chats service was disposed', {});
        }
    }
    constructor(port, bus, patcher) {
        this.bus = bus;
        // HB-975 addendum 25: the constructor validated nothing —
        // an array port/bus/patcher constructed cleanly and the
        // first patch applied, then the emit died raw.
        // HB-1004 addendum 216: the record probe is guarded — a
        // revoked proxy takes this same refusal.
        if (!isRecordValue(port)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'ChatsService requires a session port', {});
        }
        // HB-1004 addendum 158: the slot reads are pinned
        // under a guard — a throwing emit/applyPatch
        // getter used to escape construction raw.
        if (bus !== undefined) {
            if (!isRecordValue(bus)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'ChatsService bus must be an event bus with an emit() method', {});
            }
            let emitSlot;
            try {
                emitSlot = bus.emit;
            }
            catch {
                throw new errors_js_1.KernelError('service/invalid-request', 'ChatsService bus.emit could not be read', {});
            }
            if (typeof emitSlot !== 'function' || !isLiveCallable(emitSlot)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'ChatsService bus must be an event bus with an emit() method', {});
            }
            this.busEmit = emitSlot.bind(bus);
        }
        if (patcher !== undefined) {
            if (!isRecordValue(patcher)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'ChatsService patcher must be an app-state patcher with an applyPatch() method', {});
            }
            let applyPatchSlot;
            try {
                applyPatchSlot = patcher.applyPatch;
            }
            catch {
                throw new errors_js_1.KernelError('service/invalid-request', 'ChatsService patcher.applyPatch could not be read', {});
            }
            if (typeof applyPatchSlot !== 'function' || !isLiveCallable(applyPatchSlot)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'ChatsService patcher must be an app-state patcher with an applyPatch() method', {});
            }
        }
        this.ownsPatcher = patcher === undefined;
        this.patcher = patcher ?? new appstate_js_1.AppStatePatcher(port);
    }
    start() {
        this.disposedFlag = false;
    }
    dispose() {
        this.disposedFlag = true;
        if (this.ownsPatcher) {
            try {
                this.patcher.dispose();
            }
            catch {
                // Teardown never surfaces a patcher failure;
                // the latch above already refuses new work.
            }
        }
    }
    async apply(spec) {
        this.assertLive();
        // HB-1004 addendum 200: the patcher is a host
        // injection — a synchronous throw (or a hostile
        // applyPatch slot) escaped raw before adoptThenable
        // ever saw a result. The call itself is wrapped:
        // a structured failure passes through, anything
        // else is the app-state provider verdict.
        let result;
        try {
            result = this.patcher.applyPatch(spec);
        }
        catch (error) {
            if (isKernelError(error)) {
                throw error;
            }
            throw new errors_js_1.KernelError('service/app-state-provider-failed', 'the app-state patcher threw when a patch was applied', {});
        }
        await (0, thenable_js_1.adoptThenable)(result);
    }
    /**
     * HB-1004 addendum 209: forward one event through
     * the bound snapshot, isolated — a host emit that
     * throws synchronously (or returns a rejecting
     * thenable) loses this event only; it must never
     * fail a call whose patch already landed, nor skip
     * the modifications behind it in the same call (the
     * group-service shape).
     */
    emitEvent(event, payload) {
        if (this.disposedFlag || this.busEmit === undefined) {
            return;
        }
        try {
            (0, thenable_js_1.settleThenable)(this.busEmit(event, payload));
        }
        catch {
            // A throwing host bus loses this event only.
        }
    }
    /** Apply one chat modification: every key present is applied, in the order below. */
    async chatModify(jid, mod) {
        this.assertLive();
        // HB-858: the chat JID is validated at the head — an empty
        // (or non-string) JID used to flow raw into every patch
        // index, so an empty-id patch was sent and reported as a
        // success. Every derived method (archive/pin/mute/
        // markRead/delete/clear/star) shares this one guard.
        // HB-858 add. 1: whitespace-only is empty too — ' ' used to
        // ride into every patch index and resolve as a success.
        // HB-1018 add. 14: whitespace anywhere in the identifier
        // names no chat either — it departed verbatim.
        if (!(0, iq_js_1.isCleanIdentifier)(jid)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'chatModify requires a non-empty chat JID', {});
        }
        // HB-795 addendum 32: every patch index and emit
        // below carries the canonical spelling — a
        // device-suffixed or leading-zero jid used to
        // index a ghost patch no canonical lookup could
        // match (the favorites path canonicalised already).
        // HB-858 addendum 2: the canonicalisation is also
        // the domain binding — a ghost id refuses here,
        // before any patch is built.
        const chatId = canonicalChatId(jid);
        // The record verdict spelled out (not isRecordValue):
        // the Record<string, unknown> guard widened every
        // field read below to unknown, losing the typed
        // snapshot this method validates against.
        if (!mod || typeof mod !== 'object' || isArrayValue(mod)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'chatModify requires a modification object', {});
        }
        // HB-729 addendum 11: an unrecognised key (a typo'd
        // 'archve') used to be ignored while the recognised
        // keys applied and the call resolved as a full
        // success. Refuse unknown keys up front, before any
        // patch is applied.
        let modKeys;
        try {
            modKeys = Object.keys(mod);
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'chatModify modification could not be read', {});
        }
        for (const key of modKeys) {
            if (key !== 'archive' && key !== 'pin' && key !== 'mute' && key !== 'markRead' && key !== 'delete' && key !== 'clear' && key !== 'star') {
                throw new errors_js_1.KernelError('service/invalid-request', `chatModify received an unrecognised modification key: ${key}`, { key });
            }
        }
        // A modification object may carry several keys at once; each one
        // is its own app-state patch and its own event, applied in a
        // fixed order. Returning after the first key would silently drop
        // the rest while the call resolves as a full success.
        // HB-880: the VALUE of every present key is validated here, up
        // front, before the first patch is applied or the first event
        // emitted. Each validation used to sit inside its own apply
        // branch, so a multi-key modification applied and announced
        // its early keys and only then refused a later bad key — the
        // caller saw a rejection for a call that had already taken
        // effect in part.
        // HB-1004 add. 16: snapshot every field exactly once.
        // mute and star used to be re-read in their apply branches
        // after validation, so a getter flipping between the reads
        // sent the opposite action (mute validated, unmute sent)
        // or a patch indexed by an empty message id.
        // HB-1004 addendum 123: a throwing mod getter is the
        // structured invalid-request verdict, never a raw escape.
        let archiveRaw;
        let pinRaw;
        let muteRaw;
        let markReadRaw;
        let deleteRaw;
        let clearRaw;
        let starRaw;
        try {
            archiveRaw = mod.archive;
            pinRaw = mod.pin;
            muteRaw = mod.mute;
            markReadRaw = mod.markRead;
            deleteRaw = mod.delete;
            clearRaw = mod.clear;
            starRaw = mod.star;
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'chatModify modification could not be read', {});
        }
        const archive = archiveRaw !== undefined ? requireBoolean(archiveRaw, 'archive') : undefined;
        const pin = pinRaw !== undefined ? requireBoolean(pinRaw, 'pin') : undefined;
        if (muteRaw !== undefined) {
            // HB-707 (+ add. 1, add. 2) / HB-673: mute is null (unmute)
            // or a positive safe-integer end timestamp. Anything else —
            // 0, NaN, non-finite, fractional, or a wrong-typed truthy
            // value the proto writer would silently coerce — used to
            // encode as mute-ON with no end while the event reported
            // the raw value; refuse it at the boundary instead. An
            // explicit undefined never reaches here (the gate above),
            // so it can no longer masquerade as an unmute.
            const mute = muteRaw;
            if (mute !== null &&
                (typeof mute !== 'number' || !Number.isSafeInteger(mute) || mute <= 0 || mute > MAX_MUTE_END_SECONDS)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'chatModify mute must be null (unmute) or a positive safe-integer end timestamp in seconds within the epoch ceiling', {});
            }
        }
        const markRead = markReadRaw !== undefined ? requireBoolean(markReadRaw, 'markRead') : undefined;
        const deleteValue = deleteRaw !== undefined ? requireBoolean(deleteRaw, 'delete') : undefined;
        const clearValue = clearRaw !== undefined ? requireBoolean(clearRaw, 'clear') : undefined;
        let star;
        if (starRaw !== undefined) {
            // HB-758 / HB-729 add. 2 / add. 3: the whole star payload is
            // validated at the boundary — a malformed payload used to
            // send a patch whose index carried a null / non-string /
            // empty message id, a missing `starred` silently encoded
            // as an unstar, and a wrong-typed truthy `fromMe` claimed
            // the message was sent by the account owner.
            const rawStar = starRaw;
            if (!isRecordValue(rawStar)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'chatModify star must be an object with messageId, starred and optional fromMe', {});
            }
            // HB-729 addendum 13: an unrecognised key inside
            // the star payload (a typo'd 'fromme') used to be
            // ignored while the recognised fields patched
            // the fromMe '0' key and the call resolved as a
            // success — the addendum 11/12 typo class one
            // level deeper. Refuse unknown star keys up
            // front, before any patch is applied.
            let starKeys;
            try {
                starKeys = Object.keys(rawStar);
            }
            catch {
                throw new errors_js_1.KernelError('service/invalid-request', 'chatModify star could not be read', {});
            }
            for (const key of starKeys) {
                if (key !== 'messageId' && key !== 'starred' && key !== 'fromMe' && key !== 'participant') {
                    throw new errors_js_1.KernelError('service/invalid-request', `chatModify star received an unrecognised key: ${key}`, { key });
                }
            }
            // HB-1004 addendum 123: same guarded read for the star
            // payload fields.
            let messageId;
            let starredRaw;
            let fromMeRaw;
            let participantRaw;
            try {
                messageId = rawStar.messageId;
                starredRaw = rawStar.starred;
                fromMeRaw = rawStar.fromMe;
                participantRaw = rawStar.participant;
            }
            catch {
                throw new errors_js_1.KernelError('service/invalid-request', 'chatModify star could not be read', {});
            }
            reqNonBlankId(messageId, 'chatModify star.messageId must be a non-empty string');
            // HB-1047: the participant slot names the message
            // key's sender. A group star without it would
            // patch the '0' key that does not exist, so it
            // refuses here; a direct, channel or interop chat
            // has no participant in its key, so naming one
            // there refuses instead of patching a ghost key.
            // A broadcast message key does carry its poster,
            // so the participant stays optional there.
            const chatKind = (0, identity_js_1.classifyAddress)(chatId);
            let participant;
            if (participantRaw !== undefined) {
                if (chatKind !== 'group' && chatKind !== 'broadcast') {
                    throw new errors_js_1.KernelError('service/invalid-request', 'chatModify star.participant names no sender outside a group or broadcast chat', {});
                }
                participant = canonicalStarParticipant(reqNonBlankId(participantRaw, 'chatModify star.participant must be a non-empty string'));
            }
            else if (chatKind === 'group') {
                throw new errors_js_1.KernelError('service/invalid-request', 'chatModify star on a group chat requires the message participant', {});
            }
            star = {
                messageId,
                starred: requireBoolean(starredRaw, 'star.starred'),
                fromMe: fromMeRaw !== undefined ? requireBoolean(fromMeRaw, 'star.fromMe') : false,
                ...(participant !== undefined ? { participant } : {})
            };
        }
        let applied = false;
        if (archive !== undefined) {
            await this.apply({
                collection: 'regular_low',
                index: ['archive', chatId],
                apiVersion: 3,
                operation: 'SET',
                actionField: appstate_js_1.SYNC_ACTION_FIELD.archive,
                actionInner: (0, appstate_js_1.boolAction)(archive)
            });
            this.emitEvent('chats.update', { chats: [{ id: chatId, archived: archive }] });
            applied = true;
        }
        if (pin !== undefined) {
            await this.apply({
                collection: 'regular_low',
                index: ['pin_v1', chatId],
                apiVersion: 5,
                operation: 'SET',
                actionField: appstate_js_1.SYNC_ACTION_FIELD.pin,
                actionInner: (0, appstate_js_1.boolAction)(pin)
            });
            this.emitEvent('chats.update', { chats: [{ id: chatId, pinned: pin }] });
            applied = true;
        }
        if (muteRaw !== undefined) {
            const mute = muteRaw;
            const writer = new proto_js_1.ProtoWriter().boolField(1, mute !== null);
            if (mute) {
                writer.varintField(2, mute);
            }
            await this.apply({
                collection: 'regular_high',
                index: ['mute', chatId],
                apiVersion: 2,
                operation: 'SET',
                actionField: appstate_js_1.SYNC_ACTION_FIELD.mute,
                actionInner: writer.finish()
            });
            this.emitEvent('chats.update', { chats: [{ id: chatId, muteEnd: mute ?? null }] });
            applied = true;
        }
        if (markRead !== undefined) {
            await this.apply({
                collection: 'regular_low',
                index: ['markChatAsRead', chatId],
                apiVersion: 3,
                operation: 'SET',
                actionField: appstate_js_1.SYNC_ACTION_FIELD.markRead,
                actionInner: (0, appstate_js_1.boolAction)(markRead)
            });
            this.emitEvent('chats.update', { chats: [{ id: chatId, markRead }] });
            applied = true;
        }
        // HB-729 addendum 11: delete:false / clear:false are
        // recognised modifications that apply nothing — they
        // used to fall into the 'no recognised modification'
        // refusal below, unlike archive:false.
        if (deleteValue !== undefined) {
            if (deleteValue) {
                await this.apply({
                    collection: 'regular_high',
                    index: ['deleteChat', chatId, '1'],
                    apiVersion: 6,
                    operation: 'SET',
                    actionField: appstate_js_1.SYNC_ACTION_FIELD.deleteChat,
                    actionInner: new Uint8Array(0)
                });
                // The deleteChat patch is the recorded wire path for a chat
                // leaving the list: announce it as a deletion, not an update.
                this.emitEvent('chats.delete', { ids: [chatId] });
            }
            applied = true;
        }
        if (clearValue !== undefined && !clearValue) {
            applied = true;
        }
        if (clearValue) {
            await this.apply({
                collection: 'regular_high',
                index: ['clearChat', chatId, '1', '0'],
                apiVersion: 6,
                operation: 'SET',
                actionField: appstate_js_1.SYNC_ACTION_FIELD.clearChat,
                actionInner: new Uint8Array(0)
            });
            this.emitEvent('chats.update', { chats: [{ id: chatId, cleared: true }] });
            applied = true;
        }
        if (star !== undefined) {
            await this.apply({
                collection: 'regular_low',
                index: ['star', chatId, star.messageId, star.fromMe ? '1' : '0', star.participant ?? '0'],
                apiVersion: 2,
                operation: 'SET',
                actionField: appstate_js_1.SYNC_ACTION_FIELD.star,
                actionInner: (0, appstate_js_1.boolAction)(star.starred)
            });
            this.emitEvent('chats.update', { chats: [{ id: chatId }] });
            applied = true;
        }
        if (!applied) {
            throw new errors_js_1.KernelError('service/invalid-request', 'chatModify received no recognised modification', {});
        }
    }
    async archiveChat(jid, archived) {
        return this.chatModify(jid, { archive: archived });
    }
    async pinChat(jid, pinned) {
        return this.chatModify(jid, { pin: pinned });
    }
    async muteChat(jid, muteEndTimestampSeconds) {
        return this.chatModify(jid, { mute: muteEndTimestampSeconds });
    }
    /**
     * Mute for a relative duration instead of an absolute end
     * timestamp: the host no longer does its own clock arithmetic
     * (the classic seconds-vs-milliseconds slip produced mutes
     * ending in 1970 or in the year 56000). The duration is a
     * positive safe integer of seconds bounded by
     * MAX_MUTE_DURATION_SECONDS; `nowSeconds` is injectable for
     * tests and defaults to the current time.
     */
    async muteChatFor(jid, durationSeconds, nowSeconds) {
        if (typeof durationSeconds !== 'number' ||
            !Number.isSafeInteger(durationSeconds) ||
            durationSeconds <= 0 ||
            durationSeconds > MAX_MUTE_DURATION_SECONDS) {
            throw new errors_js_1.KernelError('service/invalid-request', `muteChatFor durationSeconds must be a positive safe-integer number of seconds of at most ${MAX_MUTE_DURATION_SECONDS}`, {});
        }
        const now = nowSeconds === undefined ? Math.floor(Date.now() / 1000) : nowSeconds;
        if (typeof now !== 'number' || !Number.isSafeInteger(now) || now < 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'muteChatFor nowSeconds must be a non-negative safe integer when present', {});
        }
        return this.chatModify(jid, { mute: now + durationSeconds });
    }
    async markChatRead(jid, read = true) {
        return this.chatModify(jid, { markRead: read });
    }
    async deleteChat(jid) {
        return this.chatModify(jid, { delete: true });
    }
    async clearChat(jid) {
        return this.chatModify(jid, { clear: true });
    }
    async starMessage(jid, messageId, starred, fromMe = false, participant) {
        return this.chatModify(jid, { star: { messageId, starred, fromMe, ...(participant !== undefined ? { participant } : {}) } });
    }
    /**
     * Favorites: one patch against the 'favorites' index of the
     * 'regular_low' collection (apiVersion 5). The action is
     * SyncActionValue field 56, a repeated list of favorite entries
     * whose field 1 is the chat id; adding uses a SET mutation and
     * removing a REMOVE mutation.
     */
    async addToFavorites(jids) {
        return this.favoritesPatch(jids, 'SET');
    }
    async removeFromFavorites(jids) {
        return this.favoritesPatch(jids, 'REMOVE');
    }
    async favoritesPatch(jids, operation) {
        this.assertLive();
        // HB-982 addendum 66: a total cap binds the whole call —
        // the per-patch batching below had no total bound, so a
        // 25.600-entry list departed as 100 patches in one call.
        // An absurd claimed length is refused before any
        // snapshot read, and the snapshot walk enforces the
        // total on unique validated ids under a separate
        // examined budget (a lying iterator cannot outrun the
        // length claim either way).
        // HB-1004 addendum 200: the caller's list is host
        // data — a Proxy length/iterator (or element) getter
        // throwing mid-walk escaped raw. The whole snapshot
        // walk is guarded: a structured refusal passes
        // through, anything else is the invalid-request
        // verdict for an unreadable list.
        const jidList = [];
        try {
            if (isArrayValue(jids) && jids.length > MAX_FAVORITES_TOTAL * 16) {
                throw new errors_js_1.KernelError('service/invalid-request', `favorites accepts at most ${MAX_FAVORITES_TOTAL} chat ids per call, got ${jids.length}`, {
                    count: jids.length,
                    max: MAX_FAVORITES_TOTAL
                });
            }
            // HB-1004 (+ add. 30): snapshot the caller's array once, at
            // the head — batches used to be sliced from the live array
            // after each await, so a mid-flight mutation sent
            // unvalidated ids or dropped validated ones, and an element
            // getter could flip between validation and the patch.
            if (!isArrayValue(jids)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'favorites requires at least one chat id', {});
            }
            const seenFavorites = new Set();
            let examinedFavorites = 0;
            for (const jid of jids) {
                examinedFavorites++;
                if (examinedFavorites > MAX_FAVORITES_TOTAL * 16) {
                    throw new errors_js_1.KernelError('service/invalid-request', `favorites accepts at most ${MAX_FAVORITES_TOTAL} chat ids per call, got ${examinedFavorites}`, {
                        count: examinedFavorites,
                        max: MAX_FAVORITES_TOTAL
                    });
                }
                // HB-857: every element is validated before any patch is
                // built — an empty-string id used to pass the proto
                // writer's string gate, so an empty-id favorite patch was
                // sent, resolved, and emitted as a chats.update.
                // HB-858 add. 1: same whitespace facet as chatModify.
                // HB-1018 add. 14: whitespace anywhere neither.
                if (!(0, iq_js_1.isCleanIdentifier)(jid)) {
                    throw new errors_js_1.KernelError('service/invalid-request', 'favorites chat ids must be non-empty strings', {});
                }
                // HB-795 addendum 29: dedupe, the patch and the
                // emit all carry the canonical spelling.
                // HB-858 addendum 2: the same choke point binds
                // the domain — a ghost favorite id refuses
                // before any patch is built.
                const chatId = canonicalChatId(jid);
                if (seenFavorites.has(chatId)) {
                    continue;
                }
                if (jidList.length >= MAX_FAVORITES_TOTAL) {
                    throw new errors_js_1.KernelError('service/invalid-request', `favorites accepts at most ${MAX_FAVORITES_TOTAL} chat ids per call, got ${jidList.length + 1}`, {
                        count: jidList.length + 1,
                        max: MAX_FAVORITES_TOTAL
                    });
                }
                seenFavorites.add(chatId);
                jidList.push(chatId);
            }
        }
        catch (error) {
            if (isKernelError(error)) {
                throw error;
            }
            throw new errors_js_1.KernelError('service/invalid-request', 'favorites chat ids could not be read', {});
        }
        if (jidList.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'favorites requires at least one chat id', {});
        }
        // HB-795 add. 12: a chat id listed twice was patched
        // and emitted twice. Dedupe first-wins after
        // validation, before batching.
        const uniqueJidList = [...new Set(jidList)];
        // One patch carries at most 256 entries: send a larger set as
        // successive patches and emit one update per batch that actually
        // reached the server, so the event never claims chats the wire
        // never saw. A later batch that fails rejects with the earlier
        // batches already emitted — partial success stays observable.
        for (let offset = 0; offset < uniqueJidList.length; offset += MAX_FAVORITES_PER_PATCH) {
            const batch = uniqueJidList.slice(offset, offset + MAX_FAVORITES_PER_PATCH);
            const writer = new proto_js_1.ProtoWriter();
            for (const jid of batch) {
                const favorite = new proto_js_1.ProtoWriter().stringField(1, jid).finish();
                writer.bytesField(1, favorite);
            }
            await this.apply({
                collection: 'regular_low',
                index: ['favorites'],
                apiVersion: 5,
                operation,
                actionField: appstate_js_1.SYNC_ACTION_FIELD.favorites,
                actionInner: writer.finish()
            });
            this.emitEvent('chats.update', { chats: batch.map((id) => ({ id })) });
        }
    }
    /**
     * D-1698-B / D-1704-J: build the recorded direct-chat theme
     * content (a protocol message of type CHAT_THEME_SETTING carrying
     * the theme setting) for a host to send through the messages
     * service. The input is validated by running it through the one
     * shared content builder, so a malformed theme fails here with
     * the builder's structured error, not at send time.
     */
    buildDirectChatThemeContent(input) {
        // HB-975 addendum 30: an array is not a theme record —
        // the snapshot copy used to launder it into an object the
        // builder accepted.
        if (isArrayValue(input)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'buildDirectChatThemeContent requires a theme object', {});
        }
        // HB-1004 add. 49: validate and return the snapshot, never
        // the caller's live object (see copyChatThemeInput).
        const content = { chatTheme: copyChatThemeInput(input) };
        (0, message_proto_js_1.buildMessageProto)(content);
        return content;
    }
    // ---- direct-chat theme (unsupported: see the file header) ---------------
    async setDirectChatWallpaper(jid, imageBytes) {
        void jid;
        void imageBytes;
        throw (0, iq_js_1.unsupportedError)('chats', 'setDirectChatWallpaper', 'direct-chat theme wire shape unverified');
    }
    async resetDirectChatWallpaper(jid) {
        void jid;
        throw (0, iq_js_1.unsupportedError)('chats', 'resetDirectChatWallpaper', 'direct-chat theme wire shape unverified');
    }
    async setDirectChatColorScheme(jid, scheme) {
        void jid;
        void scheme;
        throw (0, iq_js_1.unsupportedError)('chats', 'setDirectChatColorScheme', 'direct-chat theme wire shape unverified');
    }
    /** Exposed for tests and hosts that need the encoded index bytes. */
    static encodeIndex(index) {
        // HB-1004 addendum 257: the index was stringified
        // verbatim — a non-array (42, null) encoded as a
        // fabricated index, a non-string element rode into
        // the bytes, and a circular/toJSON-throwing/revoked
        // value escaped raw. The index is an array of strings
        // or it is refused; the snapshot walk and the
        // stringify both run guarded.
        if (!isArrayValue(index)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'encodeIndex requires an array of strings', {});
        }
        const snapshot = [];
        try {
            let examined = 0;
            for (const entry of index) {
                examined += 1;
                if (examined > 8192) {
                    throw new errors_js_1.KernelError('service/invalid-request', 'encodeIndex accepts at most 8192 index entries', { count: examined });
                }
                if (typeof entry !== 'string') {
                    throw new errors_js_1.KernelError('service/invalid-request', 'encodeIndex entries must be strings', { index: examined - 1 });
                }
                snapshot.push(entry);
            }
        }
        catch (error) {
            if (isKernelError(error)) {
                throw error;
            }
            throw new errors_js_1.KernelError('service/invalid-request', 'encodeIndex index could not be read (an accessor threw)', {});
        }
        let encoded;
        try {
            encoded = JSON.stringify(snapshot);
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'encodeIndex index is not JSON-serialisable', {});
        }
        return textEncoder.encode(encoded);
    }
}
exports.ChatsService = ChatsService;
//# sourceMappingURL=chats.js.map