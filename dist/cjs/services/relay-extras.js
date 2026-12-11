"use strict";
// Relay set (spec/catalog-fragments/p2-relay.md, D-1487-L..Q plus the
// two unlettered minors footerAudio and product-header).
//
// The recorded facts for this set are surface names plus one-line
// behaviour descriptions only — no new wire shapes. This module
// therefore builds ONLY on catalog-verified shapes through the shared
// encoder / outgoing builder (broadcast relay of ordinary content,
// location + interactive card, view-once text, the reaction shape), or
// runs through a caller-injected port where the engine or wire shape
// is not recorded (audio loudness processing, keep-in-chat), or refuses
// structurally where nothing at all is recorded (footerAudio,
// product-header). Nothing here invents a field, and no facet is
// dropped silently: unrecorded facets are named in `deferred` lists or
// in the structured refusal itself.
Object.defineProperty(exports, "__esModule", { value: true });
exports.buildProductHeader = exports.buildFooterAudio = exports.sendStickerReaction = exports.buildStickerReaction = exports.sendViewOnceText = exports.buildViewOnceText = exports.sendLocationButtonCard = exports.buildLocationButtonCard = exports.LOCATION_CARD_DEFERRED = exports.unkeepInChat = exports.keepInChat = exports.KeepInChat = exports.validateKeepMessageKey = exports.normalizeAudioWith = exports.AudioNormalizer = exports.validateAudioNormalizeParams = exports.DEFAULT_TRUE_PEAK_DBTP = exports.DEFAULT_TARGET_LUFS = exports.broadcastJidList = exports.BroadcastRelay = exports.validateBroadcastJidList = exports.MAX_BROADCAST_JIDS = void 0;
const identity_js_1 = require("../identity/identity.js");
const errors_js_1 = require("../kernel/errors.js");
const content_js_1 = require("./content.js");
const message_proto_js_1 = require("./message-proto.js");
const serviceFail = (code, message, context) => {
    throw new errors_js_1.KernelError(`service/${code}`, message, context);
};
const contentFail = (code, message, context) => {
    throw new errors_js_1.KernelError(`content/${code}`, message, context);
};
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const reqJid = (value, what) => {
    // HB-1018 addendum 1: a whitespace-bearing JID is no address.
    if (typeof value !== 'string' || value.length === 0 || /[\s\u0000-\u001f\u007f]/.test(value)) {
        return serviceFail('invalid-request', `${what} must be a non-empty string`, { what });
    }
    return value;
};
// HB-1004 addenda 58/64: read a sender port's send method
// exactly once and pin it for the whole call — a getter flip
// split one logical send across two transports, and a
// throwing second read escaped as a raw Error. Returns
// undefined for a missing/throwing/non-function method; the
// caller raises its own structured no-sender refusal.
const pinSend = (sender) => {
    if (sender === null || sender === undefined || typeof sender !== 'object') {
        return undefined;
    }
    try {
        const send = sender.send;
        return typeof send === 'function' ? send : undefined;
    }
    catch {
        return undefined;
    }
};
const reqFiniteInRange = (value, what, min, max, code) => {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
        return serviceFail(code, `${what} must be a finite number in ${min}..${max}`, { what });
    }
    return value;
};
// ---- L: broadcast-list relay ------------------------------------------------------
/** Local v3 bound on one broadcast relay fan-out (see the fragment entry). */
exports.MAX_BROADCAST_JIDS = 256;
/**
 * Validates a caller-supplied broadcast JID list: an array of
 * 1..MAX_BROADCAST_JIDS entries, every entry an address classified
 * `broadcast`; duplicates collapse keeping first-seen order (the local
 * v3 decision recorded in the fragment). Anything else is rejected
 * structurally before any send happens.
 */
const validateBroadcastJidList = (input) => {
    if (!Array.isArray(input) || input.length === 0) {
        return serviceFail('broadcast-invalid-list', 'a broadcast relay needs a non-empty array of broadcast JIDs');
    }
    // HB-1004 addendum 34: snapshot the elements once (bounded
    // by the cap) — a Proxy length answered the cap check with 1
    // and the iterator with 300.
    const snapshot = [];
    for (const entry of input) {
        snapshot.push(entry);
        if (snapshot.length > exports.MAX_BROADCAST_JIDS) {
            return serviceFail('broadcast-invalid-list', `a broadcast relay list is capped at ${exports.MAX_BROADCAST_JIDS} JIDs`, {
                count: snapshot.length
            });
        }
    }
    const seen = new Set();
    const jids = [];
    for (const entry of snapshot) {
        if (typeof entry !== 'string' || entry.length === 0 || /[\s\u0000-\u001f\u007f]/.test(entry)) {
            return serviceFail('broadcast-invalid-list', 'every broadcast JID must be a non-empty string');
        }
        if ((0, identity_js_1.classifyAddress)(entry) !== 'broadcast') {
            return serviceFail('broadcast-invalid-list', 'every relay target must be a broadcast address', { jid: entry });
        }
        if (!seen.has(entry)) {
            seen.add(entry);
            jids.push(entry);
        }
    }
    return jids;
};
exports.validateBroadcastJidList = validateBroadcastJidList;
/** Broadcast-list relay over an injected sender port. One instance, no module-level state. */
class BroadcastRelay {
    sender;
    constructor(sender) {
        this.sender = sender;
    }
    async relay(jidListInput, content, optionsInput) {
        const jids = (0, exports.validateBroadcastJidList)(jidListInput);
        // The relay options are shape-validated at the boundary
        // (HB-753): a JS host supplying a non-object options value, or
        // a non-boolean legacyInteractive, is refused structurally
        // instead of being silently read as the default.
        if (optionsInput !== undefined && !isRecord(optionsInput)) {
            return serviceFail('invalid-request', 'broadcast relay options must be an object when supplied');
        }
        const legacyOption = optionsInput?.['legacyInteractive'];
        if (legacyOption !== undefined && typeof legacyOption !== 'boolean') {
            return serviceFail('invalid-request', 'broadcast relay legacyInteractive must be a boolean when supplied');
        }
        const legacyInteractive = legacyOption !== false;
        // HB-1004 addendum 4: snapshot the content once — the
        // validation build, every per-JID send and the reported
        // protoBytes must name the same message, not whatever a
        // caller mutation during an earlier send turned it into.
        content = (0, content_js_1.snapshotPlainValue)(content);
        // Built once through the shared outgoing builder: an unencodable
        // content fails here, before any per-JID send is attempted. The
        // build carries the caller's legacy decision (HB-753): with
        // conversion requested it is made with legacyInteractive: false,
        // exactly the build the per-JID send path performs, so the
        // returned protoBytes are the bytes that leave.
        const built = (0, content_js_1.buildOutgoing)(content, { legacyInteractive });
        if (this.sender === undefined) {
            return serviceFail('broadcast-no-sender', 'this broadcast relay was created without a sender port; build the content yourself and deliver it per JID');
        }
        const sender = this.sender;
        // HB-1004 addendum 58: pin send once for the whole relay
        // instead of re-reading the getter per recipient.
        const send = pinSend(sender);
        const delivered = [];
        const failures = [];
        for (const jid of jids) {
            try {
                // The validation build's secret rides along on every
                // per-JID send (HB-616): without it each send rebuilt
                // the content with a FRESH random secret, so the
                // returned protoBytes / messageSecret matched nothing
                // that was ever sent. With it, every send stamps the
                // one shared secret and the returned build IS the build
                // each recipient received. The parity options ride
                // along too (HB-740 / HB-753): the validation build
                // was made with the caller's legacy decision and the
                // caller's mention forms, so the sender is told to
                // build the same way — its default rebuild converts
                // the shape and reconciles mentions through its
                // identity map, and the returned protoBytes then
                // named bytes no recipient ever received.
                // A fresh copy per recipient: a sender mutating the
                // content it was handed must not rewrite the next
                // recipient's message (HB-1004 addendum 4). The
                // secret is copied per recipient the same way
                // (HB-1004 addendum 52): the one built secret used
                // to ride as a live alias to every recipient and
                // into the result, so the first sender's mutation
                // rewrote what later recipients stamped and what
                // the result reported.
                if (send === undefined) {
                    return serviceFail('broadcast-no-sender', 'this broadcast relay sender port has no send() method');
                }
                await send.call(sender, jid, (0, content_js_1.snapshotPlainValue)(content), {
                    legacyInteractive,
                    mentionFormat: 'keep',
                    ...(built.messageSecret !== undefined ? { messageSecret: new Uint8Array(built.messageSecret) } : {})
                });
                delivered.push(jid);
            }
            catch (error) {
                failures.push({
                    jid,
                    code: error instanceof errors_js_1.KernelError ? error.code : 'service/broadcast-send-failed',
                    message: error instanceof Error ? error.message : String(error)
                });
            }
        }
        const result = {
            jids,
            protoBytes: built.protoBytes,
            requiresBiz: built.requiresBiz,
            delivered,
            failures
        };
        if (built.messageSecret !== undefined) {
            // A separate copy (HB-1004 addendum 52): the result
            // must not alias the build the sends were stamped from.
            result.messageSecret = new Uint8Array(built.messageSecret);
        }
        return result;
    }
}
exports.BroadcastRelay = BroadcastRelay;
/** Convenience: relay one content value to a broadcast JID list through a sender port. */
const broadcastJidList = async (sender, jidList, content, options) => {
    return new BroadcastRelay(sender).relay(jidList, content, options);
};
exports.broadcastJidList = broadcastJidList;
exports.DEFAULT_TARGET_LUFS = -16;
exports.DEFAULT_TRUE_PEAK_DBTP = -1;
/** Validates and resolves loudness parameters at the boundary; every number is sanitised here. */
const validateAudioNormalizeParams = (input) => {
    if (input !== undefined && !isRecord(input)) {
        return serviceFail('audio-normalize-invalid-params', 'audio normalisation parameters must be an object when present');
    }
    const record = (input ?? {});
    // HB-1004 addendum 64: pin each field from one read — the
    // presence check and the range check used to read the same
    // getter twice, so a flip/throw escaped raw.
    const targetLufs = record['targetLufs'];
    const truePeakDbtp = record['truePeakDbtp'];
    const loudnessRangeLu = record['loudnessRangeLu'];
    const resolved = {
        targetLufs: targetLufs === undefined ? exports.DEFAULT_TARGET_LUFS : reqFiniteInRange(targetLufs, 'targetLufs', -60, 0, 'audio-normalize-invalid-params'),
        truePeakDbtp: truePeakDbtp === undefined ? exports.DEFAULT_TRUE_PEAK_DBTP : reqFiniteInRange(truePeakDbtp, 'truePeakDbtp', -20, 0, 'audio-normalize-invalid-params')
    };
    if (loudnessRangeLu !== undefined) {
        resolved.loudnessRangeLu = reqFiniteInRange(loudnessRangeLu, 'loudnessRangeLu', 1, 50, 'audio-normalize-invalid-params');
    }
    return resolved;
};
exports.validateAudioNormalizeParams = validateAudioNormalizeParams;
const reqAudioBytes = (value) => {
    if (!(value instanceof Uint8Array) || value.length === 0) {
        return serviceFail('audio-normalize-invalid-audio', 'audio normalisation needs a non-empty Uint8Array of audio bytes');
    }
    return value;
};
/** Loudness normaliser with an injectable processor port. One instance, no module-level state. */
class AudioNormalizer {
    processor;
    constructor(processor) {
        this.processor = processor;
    }
    async normalizeAudio(audioInput, paramsInput) {
        const audio = reqAudioBytes(audioInput);
        const params = (0, exports.validateAudioNormalizeParams)(paramsInput);
        if (this.processor === undefined) {
            return serviceFail('audio-normalize-no-processor', 'no audio normalisation processor is configured: the recorded surface is loudness normalisation, but no processing engine is recorded in this tree, so a processor port must be injected');
        }
        let raw;
        try {
            // Copies across the port boundary (HB-1004 addendum
            // 52): the caller's audio buffer and the resolved
            // params object used to ride as live aliases, so a
            // processor mutating either rewrote the caller's
            // input and the params this result reports.
            raw = await this.processor({
                audio: new Uint8Array(audio),
                params: (0, content_js_1.snapshotPlainValue)(params)
            });
        }
        catch (error) {
            return serviceFail('audio-normalize-processor-failed', 'the audio normalisation processor failed', {
                reason: error instanceof Error ? error.message : String(error)
            });
        }
        if (!(raw instanceof Uint8Array) || raw.length === 0) {
            return serviceFail('audio-normalize-invalid-response', 'the audio normalisation processor must answer with a non-empty Uint8Array');
        }
        return { audio: new Uint8Array(raw), params };
    }
}
exports.AudioNormalizer = AudioNormalizer;
/** Convenience matching the recorded surface name: normalise audio through an injected processor. */
const normalizeAudioWith = async (processor, audio, params) => {
    return new AudioNormalizer(processor).normalizeAudio(audio, params);
};
exports.normalizeAudioWith = normalizeAudioWith;
// ---- N: keep / unkeep keep-in-chat (port-based, PARTIAL) ----------------------------
/**
 * Validates a message key at the boundary for keep operations: chat
 * and id are required non-empty strings; participant and fromMe are
 * shape-checked when present.
 */
const validateKeepMessageKey = (input) => {
    if (!isRecord(input)) {
        return serviceFail('keep-in-chat-invalid-key', 'a keep operation needs a message key object');
    }
    const record = input;
    const reqKeyString = (value, what) => {
        // HB-1018 addendum 1: a whitespace-bearing key field
        // names no message — refuse it like the empty string.
        if (typeof value !== 'string' || value.length === 0 || /[\s\u0000-\u001f\u007f]/.test(value)) {
            return serviceFail('keep-in-chat-invalid-key', `${what} must be a non-empty string`, { what });
        }
        return value;
    };
    // HB-1004 addendum 28: snapshot each field exactly once —
    // fromMe used to validate as true and land on the port as a
    // string from the same getter.
    const chat = record['chat'];
    const id = record['id'];
    const fromMe = record['fromMe'];
    const participant = record['participant'];
    const key = {
        chat: reqKeyString(chat, 'key.chat'),
        id: reqKeyString(id, 'key.id')
    };
    if (fromMe !== undefined) {
        if (typeof fromMe !== 'boolean') {
            return serviceFail('keep-in-chat-invalid-key', 'key.fromMe must be a boolean when present');
        }
        key.fromMe = fromMe;
    }
    if (participant !== undefined) {
        key.participant = reqKeyString(participant, 'key.participant');
    }
    return key;
};
exports.validateKeepMessageKey = validateKeepMessageKey;
/** Keep / unkeep surface over an injected port. One instance, no module-level state. */
class KeepInChat {
    port;
    constructor(port) {
        this.port = port;
    }
    async keepMessage(keyInput) {
        const applied = await this.apply(keyInput, true);
        return { key: applied.key, keep: true };
    }
    async unkeepMessage(keyInput) {
        const applied = await this.apply(keyInput, false);
        return { key: applied.key, keep: false };
    }
    async apply(keyInput, keep) {
        const key = (0, exports.validateKeepMessageKey)(keyInput);
        if (this.port === undefined) {
            return serviceFail('keep-in-chat-no-port', 'no keep-in-chat port is configured: the keep-in-chat wire shape is not recorded in this tree, so a port must be injected');
        }
        try {
            // A copy across the port boundary (HB-1004 addendum
            // 52): the validated key used to ride as a live alias
            // and the same object was returned, so a port
            // mutating it retargeted the reported key.
            await this.port.setKept({ key: (0, content_js_1.snapshotPlainValue)(key), keep });
        }
        catch (error) {
            return serviceFail('keep-in-chat-port-failed', 'the keep-in-chat port failed', {
                reason: error instanceof Error ? error.message : String(error)
            });
        }
        return { key, keep };
    }
}
exports.KeepInChat = KeepInChat;
/** Convenience matching the recorded surface names. */
const keepInChat = async (port, key) => {
    return new KeepInChat(port).keepMessage(key);
};
exports.keepInChat = keepInChat;
const unkeepInChat = async (port, key) => {
    return new KeepInChat(port).unkeepMessage(key);
};
exports.unkeepInChat = unkeepInChat;
exports.LOCATION_CARD_DEFERRED = ['location-header-single-message'];
/**
 * Builds a location button card as the two catalog-verified messages
 * that carry it: a location message, then an interactive card with one
 * cta reply button. A single-message location header is not a recorded
 * shape, so it is reported in `deferred`, never invented.
 */
const buildLocationButtonCard = (specInput) => {
    if (!isRecord(specInput)) {
        return contentFail('location-card-invalid-spec', 'a location button card needs a specification object');
    }
    const record = specInput;
    const location = {
        latitude: record['latitude'],
        longitude: record['longitude']
    };
    const name = record['name'];
    if (name !== undefined) {
        // HB-1018 add. 6: whitespace-only name/buttonId (and the
        // sibling text fields below) passed the length-only
        // guards as ghost card text; whitespace-only is not text.
        if (typeof name !== 'string' || name.trim().length === 0) {
            return contentFail('location-card-invalid-spec', 'location card name must be a non-empty string when present');
        }
        location.name = name;
    }
    const address = record['address'];
    if (address !== undefined) {
        if (typeof address !== 'string' || address.trim().length === 0) {
            return contentFail('location-card-invalid-spec', 'location card address must be a non-empty string when present');
        }
        location.address = address;
    }
    const bodyText = record['bodyText'] ?? address ?? name;
    if (typeof bodyText !== 'string' || bodyText.trim().length === 0) {
        return contentFail('location-card-missing-text', 'a location button card needs at least a name, an address or a body text');
    }
    // HB-1004 addendum 64: one read — presence check plus value
    // read let a getter answer 'open' then throw raw.
    const rawButtonId = record['buttonId'];
    const buttonId = rawButtonId === undefined ? 'open-location' : rawButtonId;
    if (typeof buttonId !== 'string' || buttonId.trim().length === 0) {
        return contentFail('location-card-invalid-spec', 'location card buttonId must be a non-empty string when present');
    }
    const footerText = record['footerText'];
    if (footerText !== undefined && (typeof footerText !== 'string' || footerText.trim().length === 0)) {
        return contentFail('location-card-invalid-spec', 'location card footerText must be a non-empty string when present');
    }
    const card = {
        interactive: {
            ...(location.name !== undefined ? { headerTitle: location.name } : {}),
            bodyText: bodyText,
            ...(footerText !== undefined ? { footerText: footerText } : {}),
            buttons: [{ name: 'cta', paramsJson: JSON.stringify({ id: buttonId }) }]
        }
    };
    const locationContent = { location };
    // Both shapes go through the shared encoder now, so malformed
    // coordinates or card fields fail structurally before any send.
    const locationBytes = (0, message_proto_js_1.buildMessageProto)(locationContent);
    const cardBytes = (0, message_proto_js_1.buildMessageProto)(card);
    return { location: locationContent, card, locationBytes, cardBytes, deferred: [...exports.LOCATION_CARD_DEFERRED] };
};
exports.buildLocationButtonCard = buildLocationButtonCard;
/**
 * Sends the location message first, then its button card, through a
 * sender port. The returned bytes are the bytes actually sent
 * (HB-616 addendum 1): both messages are rebuilt here through the
 * shared outgoing builder — the same path the sender's own build
 * takes — and the card's stamped secret is passed on the card send,
 * so the returned cardBytes byte-equal the sent card proto instead
 * of naming a secretless build nobody received. The location is not
 * a biz-required kind, so its bytes are unchanged by the rebuild.
 */
const sendLocationButtonCard = async (sender, jidInput, spec) => {
    // The sender port is shape-guarded (S-1849): a null sender used
    // to throw a raw TypeError reading 'send' on the first send out
    // of this public API, instead of the structured refusal the
    // module's sibling surfaces give for a missing port.
    const send = pinSend(sender);
    if (send === undefined) {
        return serviceFail('location-card-no-sender', 'sendLocationButtonCard requires a sender port with a send() method');
    }
    const jid = reqJid(jidInput, 'jid');
    const built = (0, exports.buildLocationButtonCard)(spec);
    const locationBuild = (0, content_js_1.buildOutgoing)(built.location);
    const cardBuild = (0, content_js_1.buildOutgoing)(built.card);
    // The parity options ride along on both sends (HB-740, second
    // site): these builds keep the caller's mention forms, so the
    // sender must not reconcile them away on its rebuild.
    // HB-1004 add. 55: snapshots cross the sender port, never
    // the objects this call returns — a sender mutating what
    // it was handed used to rewrite the returned location/card.
    const locationResult = await send.call(sender, jid, (0, content_js_1.snapshotPlainValue)(built.location), {
        legacyInteractive: true,
        mentionFormat: 'keep'
    });
    // Read the location id exactly once, here (HB-1004 addendum
    // 52): it used to be read twice inside the failure branch, so
    // a getter answering a string then throwing replaced the
    // structured partial-delivery error with the raw getter throw.
    // A throwing read degrades to "no id reported", never raw.
    let locationId;
    try {
        const rawId = typeof locationResult === 'object' && locationResult !== null
            ? locationResult.id
            : undefined;
        locationId = typeof rawId === 'string' ? rawId : undefined;
    }
    catch {
        locationId = undefined;
    }
    try {
        await send.call(sender, jid, (0, content_js_1.snapshotPlainValue)(built.card), {
            legacyInteractive: true,
            mentionFormat: 'keep',
            // A copy, not the build's live secret (HB-1004
            // addendum 52, same alias class as the broadcast
            // relay): the sender must not rewrite the secret
            // this result reports.
            ...(cardBuild.messageSecret !== undefined ? { messageSecret: new Uint8Array(cardBuild.messageSecret) } : {})
        });
    }
    catch (err) {
        // The location is already in the chat (HB-664): a bare sender
        // error here leaves the caller unable to tell a half-sent
        // pair from a clean failure, and the only retry the API
        // allowed — repeating the whole call — duplicated the
        // location under a fresh message id. The failure is
        // therefore rethrown as a structured partial-delivery error
        // carrying the fact (and, when the sender returned one, the
        // id) of the location send, so the caller can retry ONLY the
        // card.
        return contentFail('location-card-partial', 'the location message was sent but its button card failed; retry the card only — repeating the whole call would duplicate the location', {
            locationSent: true,
            ...(locationId !== undefined ? { locationMessageId: locationId } : {}),
            cause: err instanceof errors_js_1.KernelError ? err.code : 'unknown'
        });
    }
    const sent = {
        ...built,
        locationBytes: locationBuild.protoBytes,
        cardBytes: cardBuild.protoBytes
    };
    if (cardBuild.messageSecret !== undefined) {
        sent.messageSecret = new Uint8Array(cardBuild.messageSecret);
    }
    return sent;
};
exports.sendLocationButtonCard = sendLocationButtonCard;
const VIEW_ONCE_VERSIONS = new Set(['v1', 'v2', 'v2ext']);
/** Builds a view-once text: plain conversation text under the catalogued view-once modifier (default v2). */
const buildViewOnceText = (textInput, versionInput) => {
    // HB-1018 add. 6: whitespace-only free text is not a
    // message; internal spaces in real text stay legal.
    if (typeof textInput !== 'string' || textInput.trim().length === 0) {
        return contentFail('view-once-text-invalid-text', 'a view-once text needs a non-empty string');
    }
    const version = versionInput === undefined ? 'v2' : versionInput;
    if (typeof version !== 'string' || !VIEW_ONCE_VERSIONS.has(version)) {
        return contentFail('view-once-text-invalid-version', 'a view-once text version must be one of v1, v2, v2ext', {
            version: String(version)
        });
    }
    const content = { text: textInput };
    const protoBytes = (0, message_proto_js_1.buildMessageProto)(content, { viewOnce: version });
    return { content, viewOnce: version, protoBytes };
};
exports.buildViewOnceText = buildViewOnceText;
/** Delivers a view-once text's finished proto bytes through a proto sender port. */
const sendViewOnceText = async (sender, jidInput, text, version) => {
    // The sender port is shape-guarded (HB-781): a null/non-function
    // sender used to throw a raw TypeError out of this public API;
    // the module's sibling surfaces already refuse a missing port
    // structurally (broadcast-no-sender, keep-in-chat-no-port).
    if (typeof sender !== 'function') {
        return serviceFail('view-once-no-sender', 'sendViewOnceText requires a sender function to deliver the view-once proto bytes');
    }
    const jid = reqJid(jidInput, 'jid');
    const built = (0, exports.buildViewOnceText)(text, version);
    // A copy across the port boundary (HB-1004 addendum 52): the
    // built protoBytes used to ride as a live alias, so a sender
    // mutating them rewrote the bytes this result reports as sent.
    await sender(jid, new Uint8Array(built.protoBytes));
    return built;
};
exports.sendViewOnceText = sendViewOnceText;
/**
 * Builds a sticker reaction: the catalogued reaction shape aimed at a
 * sticker message's key. No distinct sticker-reaction wire shape is
 * recorded, so nothing is added over the reaction shape.
 */
const buildStickerReaction = (keyInput, textInput, senderTimestampMsInput) => {
    if (!isRecord(keyInput)) {
        return contentFail('sticker-reaction-invalid-key', 'a sticker reaction needs the target sticker message key');
    }
    // HB-1018 add. 6: as buildViewOnceText — whitespace-only
    // is not a reaction.
    if (typeof textInput !== 'string' || textInput.trim().length === 0) {
        return contentFail('sticker-reaction-invalid-text', 'a sticker reaction needs a non-empty reaction text (emoji)');
    }
    // HB-1004 addendum 34: snapshot the key fields exactly once
    // and validate them — the caller's live key used to encode
    // one chat into protoBytes and aim the sender at another.
    const keyRecord = keyInput;
    const keyChat = keyRecord['chat'];
    const keyId = keyRecord['id'];
    const keyFromMe = keyRecord['fromMe'];
    const keyParticipant = keyRecord['participant'];
    // HB-1018 addendum 1: whitespace in chat/id is no key.
    if (typeof keyChat !== 'string' || keyChat.length === 0 || /[\s\u0000-\u001f\u007f]/.test(keyChat) || typeof keyId !== 'string' || keyId.length === 0 || /[\s\u0000-\u001f\u007f]/.test(keyId)) {
        return contentFail('sticker-reaction-invalid-key', 'a sticker reaction key needs non-empty chat and id strings');
    }
    if (keyFromMe !== undefined && typeof keyFromMe !== 'boolean') {
        return contentFail('sticker-reaction-invalid-key', 'a sticker reaction key fromMe must be a boolean when present');
    }
    if (keyParticipant !== undefined && (typeof keyParticipant !== 'string' || keyParticipant.length === 0 || /[\s\u0000-\u001f\u007f]/.test(keyParticipant))) {
        return contentFail('sticker-reaction-invalid-key', 'a sticker reaction key participant must be a non-empty string when present');
    }
    const key = {
        chat: keyChat,
        id: keyId,
        ...(keyFromMe !== undefined ? { fromMe: keyFromMe } : {}),
        ...(keyParticipant !== undefined ? { participant: keyParticipant } : {})
    };
    const reaction = {
        key,
        text: textInput
    };
    if (senderTimestampMsInput !== undefined) {
        if (typeof senderTimestampMsInput !== 'number' || !Number.isFinite(senderTimestampMsInput) || senderTimestampMsInput < 0) {
            return contentFail('sticker-reaction-invalid-timestamp', 'a sticker reaction timestamp must be a finite non-negative number when present');
        }
        reaction.senderTimestampMs = Math.floor(senderTimestampMsInput);
    }
    const content = { reaction };
    // The shared encoder validates the key fully (chat + id required).
    const protoBytes = (0, message_proto_js_1.buildMessageProto)(content);
    return { content, protoBytes };
};
exports.buildStickerReaction = buildStickerReaction;
/** Sends a sticker reaction through a sender port. */
const sendStickerReaction = async (sender, jidInput, key, text, senderTimestampMs) => {
    // The sender port is shape-guarded (S-1849): a null sender used
    // to throw a raw TypeError reading 'send' out of this public
    // API; the module's sibling surfaces refuse a missing port
    // structurally (broadcast-no-sender, view-once-no-sender).
    const send = pinSend(sender);
    if (send === undefined) {
        return serviceFail('sticker-reaction-no-sender', 'sendStickerReaction requires a sender port with a send() method');
    }
    const jid = reqJid(jidInput, 'jid');
    const built = (0, exports.buildStickerReaction)(key, text, senderTimestampMs);
    // HB-1004 add. 55: a snapshot crosses the sender port, so
    // a sender mutating what it was handed cannot rewrite the
    // content this call returns as sent.
    await send.call(sender, jid, (0, content_js_1.snapshotPlainValue)(built.content));
    return built;
};
exports.sendStickerReaction = sendStickerReaction;
// ---- minors: footerAudio and product-header (DEFERRED, explicit refusal) ------------------
/**
 * footerAudio is DEFERRED: only its name and the recorder's own note
 * that clients do not render it are recorded; no footer-audio field
 * exists on any catalogued shape. This refuses structurally instead of
 * inventing a field or silently dropping the facet.
 */
const buildFooterAudio = (input) => {
    void input;
    return contentFail('footer-audio-unrecorded', 'footerAudio is deferred: no footer-audio wire shape is recorded in this tree and the recorded note says clients do not render it');
};
exports.buildFooterAudio = buildFooterAudio;
/**
 * product-header is DEFERRED: only its name and the recorder's note
 * that it needs a real business catalog are recorded; the catalogued
 * product shape is a whole product message, not a header on another
 * message, and no product-header field is recorded anywhere.
 */
const buildProductHeader = (input) => {
    void input;
    return contentFail('product-header-unrecorded', 'product-header is deferred: no product-header wire shape is recorded in this tree; send a whole product message via the verified product content key instead');
};
exports.buildProductHeader = buildProductHeader;
//# sourceMappingURL=relay-extras.js.map