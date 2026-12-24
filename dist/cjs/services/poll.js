"use strict";
// PollManager: poll creation, vote aggregation and encrypted-vote
// decryption, built on MessagesService.
//
// Protocol facts this module relies on (maintained message-schema facts):
// - A vote selects options by the SHA-256 of the option name; the
//   creation encoder stamps the same hash next to each option name.
// - The latest vote per voter replaces that voter's previous vote.
// - An encrypted vote (the poll-update shape's enc value) decrypts as:
//   sign = utf8(pollMsgId) | utf8(pollCreatorJid) | utf8(voterJid) |
//          utf8('Poll Vote') | 0x01
//   key0 = HMAC-SHA256(key = 32 zero bytes, data = pollEncKey)
//   decKey = HMAC-SHA256(key = key0, data = sign)
//   aad = utf8(pollMsgId + '\u0000' + voterJid)
//   plaintext = AES-256-GCM decrypt(encPayload, decKey, encIv, aad),
//   where the GCM tag is the last 16 bytes of encPayload; the plaintext
//   is a vote message whose repeated field 1 carries the selected option
//   hashes as raw bytes.
// - pollEncKey is the creation message's encKey field, which this layer
//   keeps identical to the messageSecret stamped by the shared builder.
Object.defineProperty(exports, "__esModule", { value: true });
exports.PollManager = exports.sha256HexOf = void 0;
const node_crypto_1 = require("node:crypto");
const identity_js_1 = require("../identity/identity.js");
const jid_js_1 = require("../kernel/codec/jid.js");
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const proto_js_1 = require("../kernel/session/proto.js");
const bounded_map_js_1 = require("../store/bounded-map.js");
const MAX_POLLS = 1_000;
const MAX_VOTERS_PER_POLL = 10_000;
const GCM_TAG_LENGTH = 16;
// HB-982 addendum 77: the send-side poll walks carry the same
// written caps the creation encoder enforces (64 options), and
// a poll id is bounded like the neighbouring clean-attr ids.
const MAX_POLL_OPTIONS = 64;
const MAX_POLL_ID_LENGTH = 1024;
const MAX_VOTE_HASHES_EXAMINED = MAX_POLL_OPTIONS * 64;
// fix2092 (HB-950 addendum 7): the lawful vote IV is the
// 12-byte value encryptVote always mints; any other length
// is not a shape a lawful sender produces.
// fix2093 (HB-982 addendum 247): a vote payload is capped
// well past the largest ingestible selection (256 distinct
// 32-byte hashes) yet far below the message proto cap, and
// the decrypted distinct-hash count takes the ingest cap.
const VOTE_IV_LENGTH = 12;
const MAX_VOTE_PAYLOAD_BYTES = 65_536;
const MAX_DECRYPTED_VOTE_HASHES = 256;
const IDENTIFIER_FORBIDDEN = /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
/**
 * HB-1018 addendum 82: one poll-id predicate for every boundary
 * that names a poll — well-formed (no lone surrogate the UTF-8
 * sign/AAD encoding would mangle to U+FFFD), free of whitespace,
 * control and invisible characters, and length-capped. The vote
 * paths used to accept ids registerPoll refuses, signing votes
 * under an id no registered poll could ever carry.
 */
const isPollId = (value) => typeof value === 'string' && value.length > 0 && value.length <= MAX_POLL_ID_LENGTH && !IDENTIFIER_FORBIDDEN.test(value);
/**
 * HB-795 addendum 36: the canonical spelling of a chat or user
 * address — device-stripped, with the digit user part free of
 * leading zeros (a group id's dash-separated parts likewise).
 * Poll identity is stored and compared in this form only: a
 * poll created under a ghost spelling ('00123@…', '123:5@…')
 * used to store that spelling verbatim, and the HB-606 chat
 * gate then discarded every vote whose wire poll key carried
 * the canonical form. An unparseable value returns unchanged;
 * the address predicates at the boundaries refuse it there.
 */
const canonicalPollAddress = (value) => {
    const parsed = (0, jid_js_1.parseJid)(value);
    if (parsed === undefined) {
        return value;
    }
    const user = parsed.user
        .split('-')
        .map((part) => (/^\d+$/.test(part) ? part.replace(/^0+(?=\d)/, '') : part))
        .join('-');
    return `${user}@${parsed.server}`;
};
// HB-1004 addendum 225: Array.isArray on a revoked proxy throws a
// raw TypeError; the guarded probe answers false so the site's
// structured refusal runs instead.
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return false;
    }
};
const isRecord = (value) => typeof value === 'object' && value !== null && !isArrayValue(value);
/**
 * fix2363 (HB-950 addendum 8): whether lawful poll
 * material carries the definitive failure fields —
 * acknowledged false, or a non-empty error/errors — beside
 * the material itself. Such material is a read its port
 * marked failed, so each site below gives it the verdict
 * malformed material already takes there instead of
 * registering or decrypting it. The empty spellings (0,
 * '', []) stay non-definitive, and an unreadable field is
 * no data, not a failure verdict.
 */
const hasDefinitiveFailureFields = (value) => {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
        return false;
    }
    try {
        const record = value;
        if (record.acknowledged === false) {
            return true;
        }
        const error = record.error;
        const errors = record.errors;
        return ((error !== undefined && error !== null && error !== false && error !== 0 && error !== '' && !(Array.isArray(error) && error.length === 0)) ||
            (errors !== undefined && errors !== null && errors !== false && errors !== 0 && errors !== '' && !(Array.isArray(errors) && errors.length === 0)));
    }
    catch {
        return false;
    }
};
/**
 * HB-1004 addendum 155: a host accessor that throws while a
 * poll boundary reads its snapshot takes that boundary's
 * structured refusal, never a raw throw.
 */
const hostReadPoll = (read, message) => {
    try {
        return read();
    }
    catch {
        throw new errors_js_1.KernelError('messages/invalid-poll', message);
    }
};
// HB-1004 addendum 287: instanceof on a revoked thrown
// value throws afresh inside the catch that exists to
// produce the structured verdict.
const isKernelErrorValue = (error) => {
    try {
        return error instanceof errors_js_1.KernelError;
    }
    catch {
        return false;
    }
};
const hostReadVote = (read, message) => {
    try {
        return read();
    }
    catch (error) {
        if (isKernelErrorValue(error)) {
            throw error;
        }
        throw new errors_js_1.KernelError('messages/invalid-vote', message);
    }
};
/**
 * HB-982 addendum 77: bounded option snapshot — validation,
 * dedupe-free storage and the 64-option cap all happen during
 * the walk, so a 200,000-option list is refused after at most
 * 65 element reads instead of being spread and regex-walked in
 * full before the encoder's cap can bite.
 */
const snapshotPollOptions = (options, boundary) => {
    if (!isArrayValue(options)) {
        throw new errors_js_1.KernelError('messages/invalid-poll', `${boundary} requires a non-empty options array`);
    }
    const snapshot = [];
    try {
        for (const option of options) {
            if (snapshot.length >= MAX_POLL_OPTIONS) {
                throw new errors_js_1.KernelError('messages/invalid-poll', `${boundary} options must carry at most ${MAX_POLL_OPTIONS} options`);
            }
            if (typeof option !== 'string' || option.trim().length === 0 || /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(option)) {
                throw new errors_js_1.KernelError('messages/invalid-poll', `${boundary} options must be non-empty strings`);
            }
            snapshot.push(option);
        }
    }
    catch (error) {
        if (isKernelErrorValue(error)) {
            throw error;
        }
        throw new errors_js_1.KernelError('messages/invalid-poll', `${boundary} options could not be read (an accessor threw)`);
    }
    if (snapshot.length === 0) {
        throw new errors_js_1.KernelError('messages/invalid-poll', `${boundary} requires a non-empty options array`);
    }
    return snapshot;
};
/** Bounded option-hash snapshot: exactly one 64-hex hash per option, stored lowercase. */
const snapshotOptionHashes = (raw, expected) => {
    if (!isArrayValue(raw)) {
        throw new errors_js_1.KernelError('messages/invalid-poll', 'registerPoll optionHashes must be an array with one hash per option');
    }
    const snapshot = [];
    try {
        for (const hash of raw) {
            if (snapshot.length >= expected) {
                throw new errors_js_1.KernelError('messages/invalid-poll', 'registerPoll optionHashes must be an array with one hash per option');
            }
            if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/i.test(hash)) {
                throw new errors_js_1.KernelError('messages/invalid-poll', 'registerPoll optionHashes must be 64-character hex strings');
            }
            // HB-950 addendum 2: hashes are stored lowercase — the
            // lookup in getResults lowercases the voter's hash, so
            // an uppercase registered hash never matched.
            snapshot.push(hash.toLowerCase());
        }
    }
    catch (error) {
        if (error instanceof errors_js_1.KernelError) {
            throw error;
        }
        throw new errors_js_1.KernelError('messages/invalid-poll', 'registerPoll optionHashes could not be read (an accessor threw)');
    }
    if (snapshot.length !== expected) {
        throw new errors_js_1.KernelError('messages/invalid-poll', 'registerPoll optionHashes must be an array with one hash per option');
    }
    return snapshot;
};
const sha256HexOf = (text) => (0, node_crypto_1.createHash)('sha256').update(text, 'utf8').digest('hex');
exports.sha256HexOf = sha256HexOf;
const hmacSha256 = (key, data) => new Uint8Array((0, node_crypto_1.createHmac)('sha256', key).update(data).digest());
const utf8 = (text) => new TextEncoder().encode(text);
/**
 * HB-950 addendum 3: poll identities are addresses, not bare
 * strings — a ghost domain (`999@evil.example`), a non-digit
 * user part (`abc@s.whatsapp.net`) or the status broadcast
 * used to be stored verbatim and, for voters/creators, fed
 * into the vote-signing string. Chat ids take the chat
 * domains (user/group), creators and voters the user domains,
 * always with a digit user part.
 */
// fix2066 (HB-950 addendum 6): the poll predicates mirror the
// send gate's segment discipline — a bare digit test stored
// ghost identities (user 0, a 40-digit user, an unkeyable
// :999 device, a device-suffixed group) canonicalised into
// chat/creator/voter facts no wire spelling can match, while
// a lawful dash group was refused. Segments are non-zero and
// capped at 32 significant digits; a user device must be
// keyable (0..255), a group carries device 0 at most, and a
// group id is at most two dash segments.
const isNonZeroCappedSegment = (segment) => /^\d+$/.test(segment) && /^(?:[1-9][0-9]{0,31})$/.test(segment.replace(/^0+(?=\d)/, ''));
const isDigitUserAddress = (value) => {
    if (typeof value !== 'string') {
        return false;
    }
    const kind = (0, identity_js_1.classifyAddress)(value);
    const parsed = (0, jid_js_1.parseJid)(value);
    return ((kind === 'user-pn' || kind === 'user-lid') &&
        parsed !== undefined &&
        isNonZeroCappedSegment(parsed.user) &&
        (parsed.device === undefined || parsed.device <= 255));
};
const isDigitChatAddress = (value) => {
    if (typeof value !== 'string') {
        return false;
    }
    const kind = (0, identity_js_1.classifyAddress)(value);
    const parsed = (0, jid_js_1.parseJid)(value);
    if (parsed === undefined) {
        return false;
    }
    if (kind === 'user-pn' || kind === 'user-lid') {
        return isNonZeroCappedSegment(parsed.user) && (parsed.device === undefined || parsed.device <= 255);
    }
    if (kind === 'group') {
        const segments = parsed.user.split('-');
        return segments.length <= 2 && segments.every(isNonZeroCappedSegment) && (parsed.device === undefined || parsed.device === 0);
    }
    return false;
};
/**
 * Observe a host thenable without orphaning either rejection
 * channel (HB-676 addendum 41): the thenable's own rejection and
 * a rejected promise RETURNED from its then() — the second used
 * to escape unhandled because the then() result was discarded,
 * and Promise.resolve(result) alone still ignores that return
 * value. The MessagesService.settleThenable pattern.
 */
const settleThenable = (result) => {
    const returned = result.then(undefined, () => { });
    if (returned !== null &&
        (typeof returned === 'object' || typeof returned === 'function') &&
        typeof returned.then === 'function') {
        void Promise.resolve(returned).then(undefined, () => { });
    }
};
/**
 * HB-1004 addendum 120: a defensive copy for every poll handed
 * out — registerPoll/getPoll used to return the live stored
 * object, so a caller mutating options/secret rewrote the
 * manager's poll, and a pushed ghost voter entered the
 * aggregation. Votes are rebuilt through the voters list (the
 * map exposes no iteration); selections are copied per voter.
 */
const copyPoll = (stored) => {
    const votes = new bounded_map_js_1.BoundedMap({ maxEntries: MAX_VOTERS_PER_POLL });
    for (const voter of stored.voters) {
        const selection = stored.votes.get(voter);
        if (selection !== undefined) {
            votes.set(voter, [...selection]);
        }
    }
    return {
        id: stored.id,
        chatId: stored.chatId,
        name: stored.name,
        options: [...stored.options],
        optionHashes: [...stored.optionHashes],
        ...(stored.secret !== undefined ? { secret: new Uint8Array(stored.secret) } : {}),
        ...(stored.creatorJid !== undefined ? { creatorJid: stored.creatorJid } : {}),
        votes,
        voters: [...stored.voters]
    };
};
class PollManager {
    /** Encrypted votes that arrived for a known poll but failed to decrypt; observable, never silent. */
    failedVoteCount = 0;
    messages;
    polls = new bounded_map_js_1.BoundedMap({ maxEntries: MAX_POLLS });
    constructor(messages) {
        // HB-828: refuse a missing messages service at construction
        // with a structured error instead of throwing a raw
        // TypeError while wiring the content hook.
        // HB-975 addendum 51: an array is not a messages service —
        // it used to construct fine and only fail raw inside
        // createPoll, where `send` was not a function.
        if (!isRecord(messages)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'PollManager requires a messages service', {});
        }
        // HB-1004 addendum 155: the onContent read and the hook
        // wiring are host reads/writes — a throwing accessor or a
        // frozen service takes the structured refusal.
        let previous;
        try {
            previous = messages.onContent;
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'PollManager messages onContent could not be read (an accessor threw)', {});
        }
        if (previous !== undefined && previous !== null && typeof previous !== 'function') {
            throw new errors_js_1.KernelError('service/invalid-request', 'PollManager requires a messages service whose onContent is a function when supplied', {});
        }
        this.messages = messages;
        try {
            messages.onContent = (info) => {
                // Isolated chain (HB-1016 / HB-676 addendum 23): a previous
                // hook that throws synchronously or rejects asynchronously
                // must neither blind this manager nor orphan its promise.
                try {
                    const result = previous?.(info);
                    if (result !== null && (typeof result === 'object' || typeof result === 'function')) {
                        const then = result.then;
                        if (typeof then === 'function') {
                            settleThenable(result);
                        }
                    }
                }
                catch {
                    // Previous-hook failures stay with that hook.
                }
                this.handleContent(info);
            };
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'PollManager could not wire the messages content hook', {});
        }
    }
    /** Create a poll through MessagesService.send and record it locally. Returns a copy of the stored poll. */
    async createPoll(chatId, name, options, opts = {}) {
        // HB-950 addendum 1: a null opts (the default covers only
        // undefined), a wrong-typed creatorJid / messageSecret and
        // non-string option elements used to throw raw TypeErrors
        // or be stored verbatim — a numeric creatorJid was coerced
        // into the vote-signing string, so peer votes failed GCM
        // with no signal at send time. Validate the whole boundary.
        // HB-975 addendum 51: an array carrying option properties
        // is not an options record.
        if (!isRecord(opts)) {
            throw new errors_js_1.KernelError('messages/invalid-poll', 'createPoll options must be an object when supplied');
        }
        // HB-729 addendum 22: an unrecognised option key is
        // refused, not dropped — a misspelt secret/creator
        // key used to create the poll under a fresh secret
        // or no creator in silence.
        {
            const known = new Set(['selectableCount', 'messageSecret', 'creatorJid', 'groupMembers', 'groupPeerBundles']);
            let keys = [];
            try {
                keys = Object.keys(opts);
            }
            catch {
                throw new errors_js_1.KernelError('messages/invalid-poll', 'createPoll options could not be read (an accessor threw)');
            }
            for (const key of keys) {
                if (!known.has(key)) {
                    throw new errors_js_1.KernelError('messages/invalid-poll', `createPoll options received an unrecognised key: ${key}`, { key });
                }
            }
        }
        // HB-1018 addendum 36: a blank or control-bearing
        // name/option names no poll, and identifiers refuse
        // whitespace/control/invisible characters anywhere.
        if (typeof chatId !== 'string' || chatId.length === 0 || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(chatId) || !isDigitChatAddress(chatId)) {
            throw new errors_js_1.KernelError('messages/invalid-poll', 'createPoll requires a chat id in a known chat domain with a digit user part');
        }
        if (typeof name !== 'string' || name.trim().length === 0 || /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(name)) {
            throw new errors_js_1.KernelError('messages/invalid-poll', 'createPoll requires a non-empty poll name');
        }
        // HB-1004 addendum 34: snapshot the options exactly once.
        // The sent list, the stored list and the option hashes all
        // derive from this one copy — a getter-backed element used
        // to send one name and store/hash another, so votes for the
        // sent option fell into the unknown bucket.
        // HB-982 addendum 77 + HB-1004 addendum 155: the snapshot
        // walk is bounded by the 64-option cap and a throwing
        // element getter takes the structured refusal.
        const pollOptions = snapshotPollOptions(options, 'createPoll');
        // Snapshot each option field once, for the same reason;
        // a throwing field getter is the same structured refusal.
        const optsUnreadable = 'createPoll options could not be read (an accessor threw)';
        const selectableCount = hostReadPoll(() => opts.selectableCount, optsUnreadable);
        const suppliedSecret = hostReadPoll(() => opts.messageSecret, optsUnreadable);
        const creatorJid = hostReadPoll(() => opts.creatorJid, optsUnreadable);
        const groupMembers = hostReadPoll(() => opts.groupMembers, optsUnreadable);
        const groupPeerBundles = hostReadPoll(() => opts.groupPeerBundles, optsUnreadable);
        if (creatorJid !== undefined && (typeof creatorJid !== 'string' || creatorJid.length === 0 || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(creatorJid) || !isDigitUserAddress(creatorJid))) {
            throw new errors_js_1.KernelError('messages/invalid-poll', 'createPoll creatorJid must be a user address with a digit user part when supplied');
        }
        // HB-1004 addendum 92: judge the intrinsic length — a
        // 16-byte secret claiming 32 through a shadowed length
        // was stored as the poll key.
        if (suppliedSecret !== undefined && (!(suppliedSecret instanceof Uint8Array) || (0, safe_render_js_1.intrinsicByteLength)(suppliedSecret) !== 32)) {
            throw new errors_js_1.KernelError('messages/invalid-poll', 'a poll message secret must be a 32-byte Uint8Array', {
                length: suppliedSecret instanceof Uint8Array ? (0, safe_render_js_1.intrinsicByteLength)(suppliedSecret) : -1
            });
        }
        // Copy the secret bytes: the stored encKey must be the key
        // that was stamped, not whatever the caller's buffer holds
        // after a later mutation.
        const secret = suppliedSecret !== undefined ? new Uint8Array(suppliedSecret) : new Uint8Array((0, node_crypto_1.randomBytes)(32));
        // HB-975 addendum 51: a messages service without a send
        // function (or with a throwing send accessor) refuses
        // structurally here instead of throwing raw mid-send.
        let sendFn;
        try {
            sendFn = this.messages.send;
        }
        catch {
            throw new errors_js_1.KernelError('messages/invalid-poll', 'createPoll messages send could not be read (an accessor threw)');
        }
        if (typeof sendFn !== 'function') {
            throw new errors_js_1.KernelError('messages/invalid-poll', 'createPoll requires a messages service with a send function');
        }
        // HB-795 addendum 36: the poll is sent to and stored
        // under the canonical chat spelling — the form the
        // wire poll key of every later vote carries.
        const canonicalChatId = canonicalPollAddress(chatId);
        const sent = await sendFn.call(this.messages, canonicalChatId, {
            pollCreation: {
                name,
                options: [...pollOptions],
                encKey: new Uint8Array(secret),
                ...(selectableCount !== undefined ? { selectableCount } : {})
            }
        }, {
            messageSecret: new Uint8Array(secret),
            ...(groupMembers !== undefined ? { groupMembers } : {}),
            ...(groupPeerBundles !== undefined ? { groupPeerBundles } : {})
        });
        // HB-1004 addendum 172: the frame has already left
        // when the send result is read, so its id takes the
        // same poll-id predicate every other boundary
        // enforces — a null result used to escape as a raw
        // TypeError (and a caller retry duplicated the poll
        // on the wire), and a numeric id stored a poll no
        // string lookup or vote could ever reach.
        const sentId = hostReadPoll(() => (isRecord(sent) ? sent['id'] : undefined), 'createPoll send result could not be read (an accessor threw); the poll frame was already sent and no poll was recorded');
        if (!isPollId(sentId)) {
            throw new errors_js_1.KernelError('messages/invalid-poll', 'createPoll send resolved without a usable poll id; the poll frame was already sent and no poll was recorded', {
                chatId: canonicalChatId
            });
        }
        const poll = {
            id: sentId,
            chatId: canonicalChatId,
            name,
            options: [...pollOptions],
            optionHashes: pollOptions.map((option) => (0, exports.sha256HexOf)(option)),
            secret,
            votes: new bounded_map_js_1.BoundedMap({ maxEntries: MAX_VOTERS_PER_POLL }),
            voters: []
        };
        if (creatorJid !== undefined) {
            poll.creatorJid = canonicalPollAddress(creatorJid);
        }
        this.polls.set(poll.id, poll);
        // HB-1004 addendum 172: a copy leaves, like registerPoll
        // and getPoll — the live stored poll let a caller
        // rewrite the vote-decryption secret and push ghost
        // voters into the aggregation.
        return copyPoll(poll);
    }
    /** Register a poll created elsewhere (e.g. received from a peer) so its votes can aggregate. */
    registerPoll(poll) {
        // HB-950: nothing was validated here — a non-array options
        // (or a non-string element, or a missing poll) surfaced as a
        // raw TypeError out of .map / the hash, and a wrong-typed
        // optionHashes was stored verbatim and poisoned every later
        // getResults() with another raw TypeError. Validate the
        // whole shape at the boundary, the ingestDecodedVote shape.
        // HB-950 addendum 1 + HB-1004 addendum 34: secret/creatorJid
        // join the validation, and every field is snapshot exactly
        // once into the stored record — a getter id used to store a
        // number under no lookup key, and the caller's options array
        // stayed aliased to the stored poll while its hashes froze.
        if (!isRecord(poll)) {
            throw new errors_js_1.KernelError('messages/invalid-poll', 'registerPoll requires a poll object');
        }
        // fix2363: a poll record carrying the definitive
        // failure fields is a read marked failed, not a
        // poll to register.
        if (hasDefinitiveFailureFields(poll)) {
            throw new errors_js_1.KernelError('messages/invalid-poll', 'registerPoll poll record carrying definitive failure fields cannot be registered');
        }
        // HB-1004 addendum 155: every record field is snapshot
        // through a guarded read — a throwing getter takes the
        // structured refusal instead of escaping raw.
        const record = poll;
        const recordUnreadable = 'registerPoll poll record could not be read (an accessor threw)';
        const id = hostReadPoll(() => record['id'], recordUnreadable);
        const chatId = hostReadPoll(() => record['chatId'], recordUnreadable);
        const name = hostReadPoll(() => record['name'], recordUnreadable);
        const optionsRaw = hostReadPoll(() => record['options'], recordUnreadable);
        const optionHashesRaw = hostReadPoll(() => record['optionHashes'], recordUnreadable);
        const secretRaw = hostReadPoll(() => record['secret'], recordUnreadable);
        const creatorJidRaw = hostReadPoll(() => record['creatorJid'], recordUnreadable);
        // HB-1018 addendum 36: the register boundary takes the
        // same blank/control binding — a whitespace-only
        // id/chatId/name used to be stored verbatim.
        // HB-982 addendum 77: the id (and chat id) also carry the
        // poll-id length cap — a 100,000-character id used to be
        // stored verbatim.
        for (const [field, value] of [
            ['id', id],
            ['chatId', chatId]
        ]) {
            if (typeof value !== 'string' || value.length === 0 || value.length > MAX_POLL_ID_LENGTH || IDENTIFIER_FORBIDDEN.test(value)) {
                throw new errors_js_1.KernelError('messages/invalid-poll', `registerPoll requires a non-empty string ${field}`);
            }
        }
        // HB-950 addendum 3: the chat id is an address (see
        // isDigitChatAddress), not any non-empty string.
        if (!isDigitChatAddress(chatId)) {
            throw new errors_js_1.KernelError('messages/invalid-poll', 'registerPoll requires a chat id in a known chat domain with a digit user part');
        }
        if (typeof name !== 'string' || name.trim().length === 0 || /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(name)) {
            throw new errors_js_1.KernelError('messages/invalid-poll', 'registerPoll requires a non-empty string name');
        }
        // HB-982 addendum 77: bounded walks — the option count
        // and the hash count are capped during the snapshot, not
        // after a full spread of a caller-sized list.
        const options = snapshotPollOptions(optionsRaw, 'registerPoll');
        let optionHashes;
        if (optionHashesRaw !== undefined) {
            optionHashes = snapshotOptionHashes(optionHashesRaw, options.length);
        }
        else {
            optionHashes = options.map((option) => (0, exports.sha256HexOf)(option));
        }
        // fix2363: secret bytes carrying the definitive
        // failure fields are a secret read marked failed —
        // registering them would plant refused material as
        // the vote-decryption key.
        if (secretRaw !== undefined && (!(secretRaw instanceof Uint8Array) || (0, safe_render_js_1.intrinsicByteLength)(secretRaw) !== 32 || hasDefinitiveFailureFields(secretRaw))) {
            throw new errors_js_1.KernelError('messages/invalid-poll', 'registerPoll secret must be a 32-byte Uint8Array when supplied', {
                length: secretRaw instanceof Uint8Array ? (0, safe_render_js_1.intrinsicByteLength)(secretRaw) : -1
            });
        }
        if (creatorJidRaw !== undefined && (typeof creatorJidRaw !== 'string' || creatorJidRaw.length === 0 || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(creatorJidRaw) || !isDigitUserAddress(creatorJidRaw))) {
            throw new errors_js_1.KernelError('messages/invalid-poll', 'registerPoll creatorJid must be a user address with a digit user part when supplied');
        }
        const stored = {
            id: id,
            // HB-795 addendum 36: identity is stored canonical,
            // like createPoll — a ghost-spelled chatId or
            // creatorJid here orphaned the poll from the
            // canonical forms the wire carries.
            chatId: canonicalPollAddress(chatId),
            name: name,
            options: [...options],
            optionHashes: [...optionHashes],
            ...(secretRaw !== undefined ? { secret: new Uint8Array(secretRaw) } : {}),
            ...(creatorJidRaw !== undefined ? { creatorJid: canonicalPollAddress(creatorJidRaw) } : {}),
            votes: new bounded_map_js_1.BoundedMap({ maxEntries: MAX_VOTERS_PER_POLL }),
            voters: []
        };
        this.polls.set(stored.id, stored);
        return copyPoll(stored);
    }
    getPoll(pollId) {
        const stored = this.polls.get(pollId);
        return stored === undefined ? undefined : copyPoll(stored);
    }
    /**
     * Ingest one already-decoded vote. The voter's latest selection
     * replaces any previous one. Hashes that match no option are kept in
     * the voter's selection and surface in the results' unknown bucket.
     */
    ingestDecodedVote(input) {
        // HB-1004 addendum 287: the input fields are
        // snapshotted once under a guard — a throwing
        // getter or iterator used to escape raw, and a
        // duplicate flood walked unbounded before the
        // distinct cap could bite (the encryptVote
        // discipline, at the ingest site).
        const unreadable = 'ingestDecodedVote input could not be read (an accessor threw)';
        const pollId = hostReadVote(() => input?.pollId, unreadable);
        const voter = hostReadVote(() => input?.voter, unreadable);
        const selectedHashes = hostReadVote(() => input?.selectedHashes, unreadable);
        // fix2427 (HB-950 addendum 9): an input record or a
        // selectedHashes list carrying the definitive
        // failure fields is a vote read marked failed, not
        // a selection to aggregate.
        if (hasDefinitiveFailureFields(input) || hasDefinitiveFailureFields(selectedHashes)) {
            throw new errors_js_1.KernelError('messages/invalid-vote', 'ingestDecodedVote input carrying definitive failure fields cannot be ingested');
        }
        if (typeof pollId !== 'string' || typeof voter !== 'string' || !isArrayValue(selectedHashes)) {
            throw new errors_js_1.KernelError('messages/invalid-vote', 'ingestDecodedVote requires pollId, voter and a selectedHashes array');
        }
        // HB-950 addendum 3: the voter is a user address, not
        // any string — a ghost voter entered the aggregation
        // (and, on the wire path, the signing identity).
        if (!isDigitUserAddress(voter)) {
            throw new errors_js_1.KernelError('messages/invalid-vote', 'ingestDecodedVote requires the voter to be a user address with a digit user part');
        }
        const poll = this.polls.get(pollId);
        if (poll === undefined) {
            throw new errors_js_1.KernelError('messages/poll-not-found', `no poll is recorded under id "${pollId}"`, { pollId });
        }
        // HB-950 addendum 2: a selection is a SET of option
        // hashes — the wire path stored duplicates verbatim and
        // getResults counted each copy (one voter, three votes
        // for one option). Dedupe case-insensitively (the
        // lookup lowercases), store the lowercase form, and
        // bound the distinct count: a selection can name the
        // poll's options plus a bounded tail of unknown hashes
        // from a mismatched option list, never an unbounded set.
        // HB-1004 addendum 287: the distinct cap bites during
        // the walk and a separate examined budget bounds a
        // duplicate flood; a throwing element getter is the
        // structured refusal.
        const selection = [];
        const seenHashes = new Set();
        const selectionCap = Math.max(poll.options.length, 256);
        let examinedHashes = 0;
        try {
            for (const hash of selectedHashes) {
                examinedHashes += 1;
                if (examinedHashes > MAX_VOTE_HASHES_EXAMINED) {
                    throw new errors_js_1.KernelError('messages/invalid-vote', `ingestDecodedVote examines at most ${MAX_VOTE_HASHES_EXAMINED} selected hashes`);
                }
                if (typeof hash !== 'string') {
                    throw new errors_js_1.KernelError('messages/invalid-vote', 'every selected hash must be a string');
                }
                const normalized = hash.toLowerCase();
                if (seenHashes.has(normalized)) {
                    continue;
                }
                if (selection.length >= selectionCap) {
                    throw new errors_js_1.KernelError('messages/invalid-vote', 'a vote selects more distinct hashes than a poll selection may carry');
                }
                seenHashes.add(normalized);
                selection.push(normalized);
            }
        }
        catch (error) {
            if (isKernelErrorValue(error)) {
                throw error;
            }
            throw new errors_js_1.KernelError('messages/invalid-vote', 'ingestDecodedVote selectedHashes could not be read (an accessor threw)');
        }
        if (poll.votes.get(voter) === undefined && !poll.voters.includes(voter)) {
            // The voter list is the aggregation walk's authority, so it
            // must stay within the same bound as the votes map: a new
            // voter past the cap evicts the oldest voter (and their
            // vote) instead of growing the list without limit.
            if (poll.voters.length >= MAX_VOTERS_PER_POLL) {
                const evicted = poll.voters.shift();
                if (evicted !== undefined) {
                    poll.votes.delete(evicted);
                }
            }
            poll.voters.push(voter);
        }
        poll.votes.set(voter, selection);
    }
    /**
     * Ergonomic counterpart of ingestDecodedVote: the caller names the
     * selected OPTIONS and this layer maps each name to the SHA-256 hash
     * the wire votes by. Composes only recorded operations of this
     * module (the option-hash derivation and ingestDecodedVote). An
     * option name the poll does not carry is refused structurally —
     * hashing it anyway would file the vote silently into the results'
     * unknown bucket. Duplicate names collapse to one selection, so a
     * repeated name can never count twice in getResults.
     */
    ingestVoteByOptions(input) {
        if (!input || typeof input !== 'object') {
            throw new errors_js_1.KernelError('messages/invalid-vote', 'ingestVoteByOptions requires pollId, voter and a selectedOptions array');
        }
        // HB-1004 addendum 287: fields snapshotted once —
        // a getter flip between the poll lookup and the
        // ingest used to file the vote under a voter the
        // lookup never judged.
        const unreadable = 'ingestVoteByOptions input could not be read (an accessor threw)';
        const pollId = hostReadVote(() => input.pollId, unreadable);
        const voter = hostReadVote(() => input.voter, unreadable);
        const selectedOptions = hostReadVote(() => input.selectedOptions, unreadable);
        // fix2428 (HB-950 addendum 10): an input record or a
        // selectedOptions list carrying the definitive
        // failure fields is a vote read marked failed, not
        // a selection to aggregate — judged here, before
        // the option names are mapped to hashes.
        if (hasDefinitiveFailureFields(input) || hasDefinitiveFailureFields(selectedOptions)) {
            throw new errors_js_1.KernelError('messages/invalid-vote', 'ingestVoteByOptions input carrying definitive failure fields cannot be ingested');
        }
        const poll = this.pollOf(pollId);
        const selectedHashes = this.hashesForOptions(poll, selectedOptions);
        this.ingestDecodedVote({ pollId: poll.id, voter, selectedHashes });
    }
    getResults(pollId) {
        const poll = this.polls.get(pollId);
        if (poll === undefined) {
            return undefined;
        }
        // An option literally named '__proto__' assigned onto a plain
        // object is swallowed by the prototype setter (HB-654 /
        // SCAN-M2): the option vanished from the counts — and its
        // votes with it — without any error. It is therefore stored
        // as an own data property, which shadows the accessor; every
        // other option name is an ordinary key. (A null-prototype
        // object would also work but changes the result's shape for
        // every consumer; the guarded key keeps counts a plain
        // record.)
        const counts = {};
        const setCount = (option, value) => {
            if (option === '__proto__') {
                Object.defineProperty(counts, option, { value, writable: true, enumerable: true, configurable: true });
            }
            else {
                counts[option] = value;
            }
        };
        for (const option of poll.options) {
            setCount(option, 0);
        }
        let unknown = 0;
        let totalVoters = 0;
        for (const voter of poll.voters) {
            const selection = poll.votes.get(voter);
            if (selection === undefined) {
                // Evicted by the voter bound; no longer counted.
                continue;
            }
            totalVoters += 1;
            for (const hash of selection) {
                const index = poll.optionHashes.indexOf(hash.toLowerCase());
                if (index >= 0) {
                    const option = poll.options[index];
                    setCount(option, (counts[option] ?? 0) + 1);
                }
                else {
                    unknown += 1;
                }
            }
        }
        return { pollId, counts, totalVoters, unknown };
    }
    /**
     * Decrypt one encrypted vote for a recorded poll. Returns the selected
     * option hashes as hex strings. Every step follows the derivation
     * recorded at the top of this file; a GCM failure is a structured
     * error, never an empty selection.
     */
    decryptVote(enc, pollId, voterJid, pollCreatorJid) {
        // HB-950 addendum 1: a null enc derefed into a raw
        // TypeError, and wrong-typed voter/creator values were
        // coerced into the signing string. Guard the boundary.
        if (!enc || typeof enc !== 'object') {
            throw new errors_js_1.KernelError('messages/invalid-vote', 'decryptVote requires an encrypted vote object');
        }
        // fix2363: an enc record carrying the definitive
        // failure fields is a vote read marked failed, the
        // invalid-vote verdict an error-only enc takes.
        if (hasDefinitiveFailureFields(enc)) {
            throw new errors_js_1.KernelError('messages/invalid-vote', 'decryptVote encrypted vote carrying definitive failure fields cannot be decrypted');
        }
        // HB-1018 addendum 82: the poll id takes the register
        // boundary's identifier predicate, not a bare non-empty
        // check (see isPollId).
        if (!isPollId(pollId) || typeof voterJid !== 'string' || voterJid.length === 0) {
            throw new errors_js_1.KernelError('messages/invalid-vote', 'decryptVote requires a poll id and a voter JID as non-empty strings');
        }
        // HB-950 addendum 3: voter and creator are signing
        // identities — user addresses with digit user parts,
        // never ghost domains fed into the HKDF sign string.
        if (!isDigitUserAddress(voterJid)) {
            throw new errors_js_1.KernelError('messages/invalid-vote', 'decryptVote requires the voter JID to be a user address with a digit user part');
        }
        if (pollCreatorJid !== undefined && (typeof pollCreatorJid !== 'string' || pollCreatorJid.length === 0 || !isDigitUserAddress(pollCreatorJid))) {
            throw new errors_js_1.KernelError('messages/invalid-vote', 'decryptVote pollCreatorJid must be a user address with a digit user part when supplied');
        }
        const encPayload = enc.encPayload;
        const encIv = enc.encIv;
        // fix2363: the payload and IV bytes take the same
        // judgement as the enc record — either one marked
        // failed refuses the vote before any decryption.
        if (hasDefinitiveFailureFields(encPayload) || hasDefinitiveFailureFields(encIv)) {
            throw new errors_js_1.KernelError('messages/invalid-vote', 'decryptVote vote payload or IV carrying definitive failure fields cannot be decrypted');
        }
        const poll = this.polls.get(pollId);
        if (poll === undefined) {
            throw new errors_js_1.KernelError('messages/poll-not-found', `no poll is recorded under id "${pollId}"`, { pollId });
        }
        if (poll.secret === undefined) {
            throw new errors_js_1.KernelError('messages/poll-secret-missing', `poll "${pollId}" has no encKey on record, so its votes cannot be decrypted`, {
                pollId
            });
        }
        const creator = pollCreatorJid ?? poll.creatorJid;
        if (creator === undefined) {
            throw new errors_js_1.KernelError('messages/poll-creator-missing', 'decrypting a poll vote needs the poll creator JID', { pollId });
        }
        // HB-1004 addendum 92: the decrypt gates and the tag
        // slicing share one intrinsic copy — a shadowed length
        // mis-sliced the GCM tag boundary.
        // fix2092 (HB-950 addendum 7) + fix2093 (HB-982
        // addendum 247): the IV is exactly 12 bytes and the
        // payload is length-capped before either is copied or
        // decrypted, so an off-shape or oversized vote takes
        // the invalid-vote verdict instead of a full decrypt.
        if (!(encPayload instanceof Uint8Array) ||
            (0, safe_render_js_1.intrinsicByteLength)(encPayload) <= GCM_TAG_LENGTH ||
            (0, safe_render_js_1.intrinsicByteLength)(encPayload) > MAX_VOTE_PAYLOAD_BYTES ||
            !(encIv instanceof Uint8Array) ||
            (0, safe_render_js_1.intrinsicByteLength)(encIv) !== VOTE_IV_LENGTH) {
            throw new errors_js_1.KernelError('messages/invalid-vote', `an encrypted vote needs a payload longer than its GCM tag and at most ${MAX_VOTE_PAYLOAD_BYTES} bytes, with a ${VOTE_IV_LENGTH}-byte IV`);
        }
        const votePayload = (0, safe_render_js_1.copyIntrinsicBytes)(encPayload);
        const voteIv = (0, safe_render_js_1.copyIntrinsicBytes)(encIv);
        // HB-950 addendum 5 (fix1752): the signing identities
        // take the canonical spelling storage keeps — a vote
        // encrypted under a device/leading-zero spelling
        // failed against the canonical stanza spelling.
        const canonicalCreator = canonicalPollAddress(creator);
        const canonicalVoter = canonicalPollAddress(voterJid);
        const sign = joinChunks([utf8(pollId), utf8(canonicalCreator), utf8(canonicalVoter), utf8('Poll Vote'), new Uint8Array([1])]);
        const key0 = hmacSha256(new Uint8Array(32), poll.secret);
        const decKey = hmacSha256(key0, sign);
        const aad = utf8(`${pollId}\u0000${canonicalVoter}`);
        let plaintext;
        try {
            const decipher = (0, node_crypto_1.createDecipheriv)('aes-256-gcm', Buffer.from(decKey), Buffer.from(voteIv));
            decipher.setAAD(Buffer.from(aad));
            decipher.setAuthTag(Buffer.from(votePayload.subarray(votePayload.length - GCM_TAG_LENGTH)));
            plaintext = Buffer.concat([
                decipher.update(Buffer.from(votePayload.subarray(0, votePayload.length - GCM_TAG_LENGTH))),
                decipher.final()
            ]);
        }
        catch (err) {
            throw new errors_js_1.KernelError('messages/poll-decrypt-failed', `poll vote decryption failed: ${err instanceof Error ? err.message : String(err)}`, {
                pollId
            });
        }
        const fields = (0, proto_js_1.readProtoFields)(new Uint8Array(plaintext));
        // HB-950 addendum 2: the wire selection is a set —
        // duplicate hash fields collapse here as well as at
        // ingest, so no caller of decryptVote can double-count.
        const hashes = [];
        const seenHashes = new Set();
        for (const field of fields) {
            if (field.field !== 1 || field.bytes === undefined) {
                continue;
            }
            const hash = Buffer.from(field.bytes).toString('hex');
            if (!seenHashes.has(hash)) {
                // fix2093 (HB-982 addendum 247): the distinct
                // count is capped during the walk at the
                // ingest selection cap, not after an
                // unbounded result list has been built.
                if (hashes.length >= MAX_DECRYPTED_VOTE_HASHES) {
                    throw new errors_js_1.KernelError('messages/invalid-vote', `a decrypted vote selects at most ${MAX_DECRYPTED_VOTE_HASHES} distinct hashes`);
                }
                seenHashes.add(hash);
                hashes.push(hash);
            }
        }
        return hashes;
    }
    /** Encrypt a vote exactly as the decryption side expects — the mirror used by tests and by senders of votes. */
    encryptVote(selectedHashes, pollId, voterJid, pollCreatorJid, encKey) {
        // HB-950 addendum 1: a null/wrong-typed encKey went
        // straight into the HMAC and a non-array selectedHashes
        // into the vote builder — raw TypeErrors both. Guard the
        // boundary with the module's structured vote error.
        if (!isArrayValue(selectedHashes)) {
            throw new errors_js_1.KernelError('messages/invalid-vote', 'encryptVote requires a selectedHashes array');
        }
        // HB-982 addendum 77 + HB-795 addendum 31: the selection
        // is a set of at most 64 option hashes — duplicates
        // collapse first-wins (case-insensitively, like ingest)
        // instead of riding the wire as repeated fields, the
        // distinct count is capped during the walk, and a
        // separate examined budget keeps a duplicate flood
        // bounded. A throwing element getter takes the
        // structured refusal.
        const hashesSnapshot = [];
        const seenHashes = new Set();
        let examinedHashes = 0;
        try {
            for (const hash of selectedHashes) {
                examinedHashes += 1;
                if (examinedHashes > MAX_VOTE_HASHES_EXAMINED) {
                    throw new errors_js_1.KernelError('messages/invalid-vote', `encryptVote examines at most ${MAX_VOTE_HASHES_EXAMINED} selected hashes`);
                }
                if (typeof hash !== 'string') {
                    throw new errors_js_1.KernelError('messages/invalid-vote', 'every selected hash must be a string');
                }
                const normalized = hash.toLowerCase();
                if (seenHashes.has(normalized)) {
                    continue;
                }
                if (hashesSnapshot.length >= MAX_POLL_OPTIONS) {
                    throw new errors_js_1.KernelError('messages/invalid-vote', `a vote selects at most ${MAX_POLL_OPTIONS} option hashes`);
                }
                seenHashes.add(normalized);
                hashesSnapshot.push(normalized);
            }
        }
        catch (error) {
            if (isKernelErrorValue(error)) {
                throw error;
            }
            throw new errors_js_1.KernelError('messages/invalid-vote', 'encryptVote selectedHashes could not be read (an accessor threw)');
        }
        // HB-1018 addendum 82: the poll id takes the register
        // boundary's identifier predicate (see isPollId) — a
        // lone-surrogate or 100,000-character id used to encrypt
        // fine under a mangled sign/AAD identity.
        if (!isPollId(pollId)) {
            throw new errors_js_1.KernelError('messages/invalid-vote', 'encryptVote requires pollId as a non-empty string');
        }
        for (const [what, value] of [
            ['voterJid', voterJid],
            ['pollCreatorJid', pollCreatorJid]
        ]) {
            if (typeof value !== 'string' || value.length === 0) {
                throw new errors_js_1.KernelError('messages/invalid-vote', `encryptVote requires ${what} as a non-empty string`);
            }
        }
        // HB-950 addendum 3: the signing identities take the
        // user-address domain (see decryptVote).
        if (!isDigitUserAddress(voterJid) || !isDigitUserAddress(pollCreatorJid)) {
            throw new errors_js_1.KernelError('messages/invalid-vote', 'encryptVote requires voter and creator JIDs to be user addresses with digit user parts');
        }
        if (!(encKey instanceof Uint8Array) || (0, safe_render_js_1.intrinsicByteLength)(encKey) !== 32) {
            throw new errors_js_1.KernelError('messages/invalid-vote', 'encryptVote encKey must be a 32-byte Uint8Array', {
                length: encKey instanceof Uint8Array ? (0, safe_render_js_1.intrinsicByteLength)(encKey) : -1
            });
        }
        // HB-950 addendum 5 (fix1752): sign/AAD identities
        // canonicalise exactly as decryptVote's do.
        const canonicalCreator = canonicalPollAddress(pollCreatorJid);
        const canonicalVoter = canonicalPollAddress(voterJid);
        const sign = joinChunks([utf8(pollId), utf8(canonicalCreator), utf8(canonicalVoter), utf8('Poll Vote'), new Uint8Array([1])]);
        const key0 = hmacSha256(new Uint8Array(32), encKey);
        const encKeyDerived = hmacSha256(key0, sign);
        const aad = utf8(`${pollId}\u0000${canonicalVoter}`);
        const voteMessage = buildVoteMessage(hashesSnapshot);
        const encIv = new Uint8Array((0, node_crypto_1.randomBytes)(12));
        const cipher = (0, node_crypto_1.createCipheriv)('aes-256-gcm', Buffer.from(encKeyDerived), Buffer.from(encIv));
        cipher.setAAD(Buffer.from(aad));
        const body = Buffer.concat([cipher.update(Buffer.from(voteMessage)), cipher.final()]);
        const tag = cipher.getAuthTag();
        return { encPayload: new Uint8Array(Buffer.concat([body, tag])), encIv };
    }
    /**
     * Ergonomic counterpart of encryptVote: the caller names the poll,
     * the voter and the selected OPTIONS, and this layer supplies the
     * poll's recorded encKey and creator JID and maps each option name
     * to its SHA-256 hash — the three facts a host otherwise has to
     * pull out of the stored poll and assemble in the right positional
     * order by hand. The encryption itself is encryptVote unchanged.
     */
    encryptVoteForPoll(pollId, voterJid, selectedOptions) {
        const poll = this.pollOf(pollId);
        if (typeof voterJid !== 'string' || voterJid.length === 0) {
            throw new errors_js_1.KernelError('messages/invalid-vote', 'encryptVoteForPoll requires the voter JID as a non-empty string');
        }
        if (poll.secret === undefined) {
            throw new errors_js_1.KernelError('messages/poll-secret-missing', `poll "${poll.id}" has no encKey on record, so its votes cannot be encrypted`, {
                pollId: poll.id
            });
        }
        if (poll.creatorJid === undefined) {
            throw new errors_js_1.KernelError('messages/poll-creator-missing', 'encrypting a poll vote for a recorded poll needs its creator JID on record', {
                pollId: poll.id
            });
        }
        const selectedHashes = this.hashesForOptions(poll, selectedOptions);
        return this.encryptVote(selectedHashes, poll.id, voterJid, poll.creatorJid, poll.secret);
    }
    /** The recorded poll under an id, with the boundary guards shared by the name-based vote helpers. */
    pollOf(pollId) {
        // HB-1018 addendum 82: same identifier predicate as the
        // register boundary (see isPollId).
        if (!isPollId(pollId)) {
            throw new errors_js_1.KernelError('messages/invalid-vote', 'a poll id must be a non-empty string');
        }
        const poll = this.polls.get(pollId);
        if (poll === undefined) {
            throw new errors_js_1.KernelError('messages/poll-not-found', `no poll is recorded under id "${pollId}"`, { pollId });
        }
        return poll;
    }
    /** Map selected option NAMES to their recorded hashes; unknown or malformed names are structured refusals, duplicates collapse. */
    hashesForOptions(poll, selectedOptions) {
        if (!isArrayValue(selectedOptions)) {
            throw new errors_js_1.KernelError('messages/invalid-vote', 'selectedOptions must be an array of option names');
        }
        // HB-1004 addendum 287: the examined budget and the
        // accessor guard join this walk too — a duplicate
        // flood or a throwing element getter used to walk
        // unbounded or escape raw.
        const hashes = [];
        let examined = 0;
        try {
            for (const option of selectedOptions) {
                examined += 1;
                if (examined > MAX_VOTE_HASHES_EXAMINED) {
                    throw new errors_js_1.KernelError('messages/invalid-vote', `selectedOptions examines at most ${MAX_VOTE_HASHES_EXAMINED} option names`);
                }
                if (typeof option !== 'string' || option.length === 0) {
                    throw new errors_js_1.KernelError('messages/invalid-vote', 'every selected option must be a non-empty option name');
                }
                const index = poll.options.indexOf(option);
                if (index < 0) {
                    throw new errors_js_1.KernelError('messages/invalid-vote', `poll "${poll.id}" has no option named "${option}"`, {
                        pollId: poll.id,
                        option: option
                    });
                }
                const hash = poll.optionHashes[index];
                if (!hashes.includes(hash)) {
                    hashes.push(hash);
                }
            }
        }
        catch (error) {
            if (isKernelErrorValue(error)) {
                throw error;
            }
            throw new errors_js_1.KernelError('messages/invalid-vote', 'selectedOptions could not be read (an accessor threw)');
        }
        return hashes;
    }
    handleContent(info) {
        const content = info.parsed.content;
        if (!('pollVote' in content)) {
            return;
        }
        const vote = content.pollVote;
        const pollId = vote.pollKey.id;
        const poll = this.polls.get(pollId);
        if (poll === undefined || poll.secret === undefined) {
            return;
        }
        // A vote only counts for the chat the poll belongs to
        // (HB-606): the vote's own poll key names the chat it votes
        // in, and it must be the poll's chat. A vote whose key names
        // a different chat (e.g. a DM chat carrying a group poll's
        // id) is ignored exactly like a vote for an unknown poll —
        // without this check, anyone holding the poll's encKey could
        // vote into the poll from outside its chat.
        // HB-795 addendum 36: both sides compare canonical —
        // stored identity is canonical since the storage
        // boundaries canonicalise, and the wire key takes the
        // same form here so a device-spelled key chat still
        // names this poll's chat.
        if (canonicalPollAddress(vote.pollKey.chat) !== poll.chatId) {
            return;
        }
        try {
            const hashes = this.decryptVote({ encPayload: vote.encPayload, encIv: vote.encIv }, pollId, info.message.from, poll.creatorJid);
            this.ingestDecodedVote({ pollId, voter: info.message.from, selectedHashes: hashes });
        }
        catch {
            this.failedVoteCount += 1;
        }
    }
}
exports.PollManager = PollManager;
const buildVoteMessage = (selectedHashes) => {
    const chunks = [];
    for (const hash of selectedHashes) {
        const bytes = Buffer.from(hash, 'hex');
        if (bytes.length !== 32) {
            throw new errors_js_1.KernelError('messages/invalid-vote', 'selected option hashes must be 64 hex characters (32 bytes)', { hash });
        }
        // field 1, wire type 2
        chunks.push(new Uint8Array([0x0a, bytes.length]), new Uint8Array(bytes));
    }
    let total = 0;
    for (const chunk of chunks) {
        total += chunk.length;
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.length;
    }
    return out;
};
const joinChunks = (chunks) => {
    let total = 0;
    for (const chunk of chunks) {
        total += chunk.length;
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.length;
    }
    return out;
};
//# sourceMappingURL=poll.js.map