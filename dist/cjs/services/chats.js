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
const errors_js_1 = require("../kernel/errors.js");
const proto_js_1 = require("../kernel/session/proto.js");
const appstate_js_1 = require("./appstate.js");
const message_proto_js_1 = require("./message-proto.js");
const iq_js_1 = require("./iq.js");
const textEncoder = new TextEncoder();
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
/** Longest relative mute muteChatFor accepts (366 days, a local bound on caller arithmetic). */
const MAX_MUTE_DURATION_SECONDS = 31_622_400;
/**
 * HB-1004 add. 49: snapshot the theme input field by field, each
 * read exactly once, before validation — the validated content
 * used to alias the caller's object, so mutating the input after
 * the build rewrote the content (a valid theme could turn invalid,
 * or silently change, between build and send). Byte fields are
 * copied. A malformed shape passes through untouched so the shared
 * builder still raises its own structured error for it.
 */
const copyChatThemeInput = (input) => {
    if (typeof input !== 'object' || input === null) {
        return input;
    }
    const record = input;
    const settingTimestampMs = record['settingTimestampMs'];
    const clearTheme = record['clearTheme'];
    const colorSchemeId = record['colorSchemeId'];
    const wallpaperRaw = record['wallpaper'];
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
        snapshot['wallpaper'] =
            typeof wallpaperRaw === 'object' && wallpaperRaw !== null && !Array.isArray(wallpaperRaw)
                ? copyChatThemeWallpaper(wallpaperRaw)
                : wallpaperRaw;
    }
    return snapshot;
};
const copyChatThemeWallpaper = (record) => {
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
        const value = record[field];
        if (value !== undefined) {
            snapshot[field] = value;
        }
    }
    for (const field of ['mediaKey', 'fileEncSha256', 'fileSha256']) {
        const value = record[field];
        if (value !== undefined) {
            snapshot[field] = value instanceof Uint8Array ? new Uint8Array(value) : value;
        }
    }
    return snapshot;
};
class ChatsService {
    bus;
    name = 'chats';
    patcher;
    constructor(port, bus, patcher) {
        this.bus = bus;
        this.patcher = patcher ?? new appstate_js_1.AppStatePatcher(port);
    }
    start() { }
    dispose() { }
    async apply(spec) {
        await this.patcher.applyPatch(spec);
    }
    /** Apply one chat modification: every key present is applied, in the order below. */
    async chatModify(jid, mod) {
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
        if (!mod || typeof mod !== 'object') {
            throw new errors_js_1.KernelError('service/invalid-request', 'chatModify requires a modification object', {});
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
        const archiveRaw = mod.archive;
        const pinRaw = mod.pin;
        const muteRaw = mod.mute;
        const markReadRaw = mod.markRead;
        const deleteRaw = mod.delete;
        const clearRaw = mod.clear;
        const starRaw = mod.star;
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
            if (mute !== null && (typeof mute !== 'number' || !Number.isSafeInteger(mute) || mute <= 0)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'chatModify mute must be null (unmute) or a positive safe-integer end timestamp in seconds', {});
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
            if (typeof rawStar !== 'object' || rawStar === null) {
                throw new errors_js_1.KernelError('service/invalid-request', 'chatModify star must be an object with messageId, starred and optional fromMe', {});
            }
            const messageId = rawStar.messageId;
            const starredRaw = rawStar.starred;
            const fromMeRaw = rawStar.fromMe;
            reqNonBlankId(messageId, 'chatModify star.messageId must be a non-empty string');
            star = {
                messageId,
                starred: requireBoolean(starredRaw, 'star.starred'),
                fromMe: fromMeRaw !== undefined ? requireBoolean(fromMeRaw, 'star.fromMe') : false
            };
        }
        let applied = false;
        if (archive !== undefined) {
            await this.apply({
                collection: 'regular_low',
                index: ['archive', jid],
                apiVersion: 3,
                operation: 'SET',
                actionField: appstate_js_1.SYNC_ACTION_FIELD.archive,
                actionInner: (0, appstate_js_1.boolAction)(archive)
            });
            this.bus?.emit('chats.update', { chats: [{ id: jid, archived: archive }] });
            applied = true;
        }
        if (pin !== undefined) {
            await this.apply({
                collection: 'regular_low',
                index: ['pin_v1', jid],
                apiVersion: 5,
                operation: 'SET',
                actionField: appstate_js_1.SYNC_ACTION_FIELD.pin,
                actionInner: (0, appstate_js_1.boolAction)(pin)
            });
            this.bus?.emit('chats.update', { chats: [{ id: jid, pinned: pin }] });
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
                index: ['mute', jid],
                apiVersion: 2,
                operation: 'SET',
                actionField: appstate_js_1.SYNC_ACTION_FIELD.mute,
                actionInner: writer.finish()
            });
            this.bus?.emit('chats.update', { chats: [{ id: jid, muteEnd: mute ?? null }] });
            applied = true;
        }
        if (markRead !== undefined) {
            await this.apply({
                collection: 'regular_low',
                index: ['markChatAsRead', jid],
                apiVersion: 3,
                operation: 'SET',
                actionField: appstate_js_1.SYNC_ACTION_FIELD.markRead,
                actionInner: (0, appstate_js_1.boolAction)(markRead)
            });
            this.bus?.emit('chats.update', { chats: [{ id: jid, markRead }] });
            applied = true;
        }
        if (deleteValue) {
            await this.apply({
                collection: 'regular_high',
                index: ['deleteChat', jid, '1'],
                apiVersion: 6,
                operation: 'SET',
                actionField: appstate_js_1.SYNC_ACTION_FIELD.deleteChat,
                actionInner: new Uint8Array(0)
            });
            // The deleteChat patch is the recorded wire path for a chat
            // leaving the list: announce it as a deletion, not an update.
            this.bus?.emit('chats.delete', { ids: [jid] });
            applied = true;
        }
        if (clearValue) {
            await this.apply({
                collection: 'regular_high',
                index: ['clearChat', jid, '1', '0'],
                apiVersion: 6,
                operation: 'SET',
                actionField: appstate_js_1.SYNC_ACTION_FIELD.clearChat,
                actionInner: new Uint8Array(0)
            });
            this.bus?.emit('chats.update', { chats: [{ id: jid, cleared: true }] });
            applied = true;
        }
        if (star !== undefined) {
            await this.apply({
                collection: 'regular_low',
                index: ['star', jid, star.messageId, star.fromMe ? '1' : '0', '0'],
                apiVersion: 2,
                operation: 'SET',
                actionField: appstate_js_1.SYNC_ACTION_FIELD.star,
                actionInner: (0, appstate_js_1.boolAction)(star.starred)
            });
            this.bus?.emit('chats.update', { chats: [{ id: jid }] });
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
    async starMessage(jid, messageId, starred, fromMe = false) {
        return this.chatModify(jid, { star: { messageId, starred, fromMe } });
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
        // HB-1004 (+ add. 30): snapshot the caller's array once, at
        // the head — batches used to be sliced from the live array
        // after each await, so a mid-flight mutation sent
        // unvalidated ids or dropped validated ones, and an element
        // getter could flip between validation and the patch.
        const jidList = Array.isArray(jids) ? [...jids] : jids;
        if (!Array.isArray(jidList) || jidList.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'favorites requires at least one chat id', {});
        }
        // HB-857: every element is validated before any patch is
        // built — an empty-string id used to pass the proto
        // writer's string gate, so an empty-id favorite patch was
        // sent, resolved, and emitted as a chats.update.
        for (const jid of jidList) {
            // HB-858 add. 1: same whitespace facet as chatModify.
            // HB-1018 add. 14: whitespace anywhere neither.
            if (!(0, iq_js_1.isCleanIdentifier)(jid)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'favorites chat ids must be non-empty strings', {});
            }
        }
        // One patch carries at most 256 entries: send a larger set as
        // successive patches and emit one update per batch that actually
        // reached the server, so the event never claims chats the wire
        // never saw. A later batch that fails rejects with the earlier
        // batches already emitted — partial success stays observable.
        for (let offset = 0; offset < jidList.length; offset += MAX_FAVORITES_PER_PATCH) {
            const batch = jidList.slice(offset, offset + MAX_FAVORITES_PER_PATCH);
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
            this.bus?.emit('chats.update', { chats: batch.map((id) => ({ id })) });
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
        return textEncoder.encode(JSON.stringify(index));
    }
}
exports.ChatsService = ChatsService;
//# sourceMappingURL=chats.js.map