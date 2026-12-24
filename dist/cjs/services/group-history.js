"use strict";
// Group history sharing (HB-795 addendum 90) — LOCAL
// surface.
//
// Recorded donor facts this module allocates: a history
// share selects at most 100 messages from the last 30
// days, shareable types only, skipping errored and
// expired-disappearing messages, deduplicated by
// id:participant:fromMe; at most one non-media pinned
// message from outside the window rides along; poll
// add-option lists are built for the selected polls; the
// bundle compresses with zlib (RFC 1950); group-status
// and view-once content never shares. A history retry
// bundle is served only to the bundle's recipient or an
// own device (own PN/LID ids and their linked alternates
// count), refused before any session work.
//
// NOT recorded, and therefore NOT invented here: the
// history bundle's proto field numbers, the reporting
// node's stanza shape, and the reporting-token
// derivation. buildGroupHistoryBundle refuses with a
// structured deferred error naming those missing shapes;
// everything else — selection, pinned choice, poll lists,
// compression, retry authorization — is the recorded
// behaviour, allocated locally like the scheduled
// surface's envelope (D-1481-B precedent).
//
// All state is caller-supplied; nothing here holds a
// module singleton. Malformed input refuses with a
// structured KernelError whose code starts with
// 'group-history/'.
Object.defineProperty(exports, "__esModule", { value: true });
exports.buildGroupHistoryBundle = exports.authorizeGroupHistoryRetry = exports.decompressGroupHistory = exports.compressGroupHistory = exports.buildPollAddOptionLists = exports.selectOutOfWindowPinnedMessages = exports.selectGroupHistoryMessages = exports.GROUP_HISTORY_MAX_POLL_TEXT_LENGTH = exports.GROUP_HISTORY_MAX_POLL_OPTIONS = exports.GROUP_HISTORY_MAX_ALTERNATES_EXAMINED = exports.GROUP_HISTORY_MAX_CANDIDATES_EXAMINED = exports.GROUP_HISTORY_MAX_COMPRESSED_BYTES = exports.GROUP_HISTORY_MAX_PLAIN_BYTES = exports.GROUP_HISTORY_MAX_PINNED = exports.GROUP_HISTORY_WINDOW_MS = exports.GROUP_HISTORY_MAX_MESSAGES = void 0;
const node_zlib_1 = require("node:zlib");
const identity_js_1 = require("../identity/identity.js");
const jid_js_1 = require("../kernel/codec/jid.js");
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const content_js_1 = require("./content.js");
const iq_js_1 = require("./iq.js");
const message_proto_js_1 = require("./message-proto.js");
/** Recorded selection cap: at most 100 shared messages. */
exports.GROUP_HISTORY_MAX_MESSAGES = 100;
/** Recorded selection window: the last 30 days. */
exports.GROUP_HISTORY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** Recorded pinned ride-along cap: at most 1 out-of-window pin. */
exports.GROUP_HISTORY_MAX_PINNED = 1;
/** Local bound on a decompressed history payload (invariant A). */
exports.GROUP_HISTORY_MAX_PLAIN_BYTES = 8 * 1024 * 1024;
/** fix2076 (HB-982 addendum 241): bound on the compressed payload itself — the plain bound plus stored-block overhead headroom, so a lawful compressGroupHistory output always fits. */
exports.GROUP_HISTORY_MAX_COMPRESSED_BYTES = exports.GROUP_HISTORY_MAX_PLAIN_BYTES + 64 * 1024;
/** HB-982 addendum 186 (fix1544): candidates one selection examines — the host array is snapshotted under this bound, never materialised whole for a 100-message result. */
exports.GROUP_HISTORY_MAX_CANDIDATES_EXAMINED = 16_384;
/** HB-1004 addendum 359 (fix1545): linked alternates one retry verdict enumerates. */
exports.GROUP_HISTORY_MAX_ALTERNATES_EXAMINED = 64;
/** HB-982 addendum 187 (fix1546): poll options one add-option list carries (the content catalog's poll bound) and the longest poll name/option text it surfaces. */
exports.GROUP_HISTORY_MAX_POLL_OPTIONS = 64;
exports.GROUP_HISTORY_MAX_POLL_TEXT_LENGTH = 1024;
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`group-history/${code}`, message, context);
};
const isRecord = (value) => {
    try {
        return typeof value === 'object' && value !== null && !Array.isArray(value);
    }
    catch {
        return false;
    }
};
const isBytes = (value) => {
    try {
        return value instanceof Uint8Array;
    }
    catch {
        return false;
    }
};
// fix2229 (HB-795 addendum 152): a record, array or byte
// payload carrying acknowledged:false or a non-empty
// error field beside otherwise lawful material is the
// sender's definitive refusal of that material (the
// batch 3.1.4 predicate) — it must judge the material
// it rides on, never read as a lawful input. Only those
// definitive fields judge; an empty error
// (undefined/null/false/''/0/[]) states nothing, and a
// throwing getter proves nothing. fix2340/fix2341
// (batch 3.1.6) extend the same judgement to the retry
// authorization material and the poll add-option record;
// a callable hook carrying the field is judged like any
// other material.
const hasDefinitiveFields = (value) => {
    try {
        if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
            return false;
        }
        const record = value;
        if (record['acknowledged'] === false) {
            return true;
        }
        const error = record['error'];
        if (error === undefined || error === null || error === false || error === '') {
            return false;
        }
        if (typeof error === 'object') {
            return !(Array.isArray(error) && error.length === 0);
        }
        return error !== 0;
    }
    catch {
        return false;
    }
};
const reqCandidate = (value, index) => {
    if (!isRecord(value)) {
        fail('invalid-input', `a group history candidate at index ${index} must be an object`, { index });
    }
    const record = value;
    const read = (field) => {
        try {
            return record[field];
        }
        catch {
            return fail('invalid-input', `a group history candidate at index ${index} could not be read (an accessor threw)`, { index, field });
        }
    };
    const id = read('id');
    const participant = read('participant');
    const fromMe = read('fromMe');
    const timestampMs = read('timestampMs');
    const content = read('content');
    const error = read('error');
    const acknowledged = read('acknowledged');
    const pinned = read('pinned');
    const expiresAtMs = read('expiresAtMs');
    // fix2077 (HB-849 addendum 39): the id becomes a
    // pollMessageId in the add-option list, so it takes the
    // clean-identifier binding — a whitespace/control id rode
    // into the selection verbatim. The participant is the
    // author identity: only a canonical user address (user-pn
    // or user-lid, non-zero decimal userpart, account spelling)
    // names an author; a newsletter/group/'0@…' participant
    // was selected as a ghost sender the dedupe could never
    // match against the wire.
    if (!(0, iq_js_1.isCleanIdentifier)(id)) {
        fail('invalid-input', `a group history candidate at index ${index} needs a bounded string id`, { index });
    }
    const participantKind = typeof participant === 'string' ? (0, identity_js_1.classifyAddress)(participant) : 'other';
    const parsedParticipant = typeof participant === 'string' ? (0, jid_js_1.parseJid)(participant) : undefined;
    if (typeof participant !== 'string' ||
        participant.length > 256 ||
        (participantKind !== 'user-pn' && participantKind !== 'user-lid') ||
        parsedParticipant === undefined ||
        !/^[1-9][0-9]{0,31}$/.test(parsedParticipant.user) ||
        participant !== `${parsedParticipant.user}@${parsedParticipant.server}`) {
        fail('invalid-input', `a group history candidate at index ${index} needs a bounded string participant`, { index });
    }
    if (typeof fromMe !== 'boolean') {
        fail('invalid-input', `a group history candidate at index ${index} needs a boolean fromMe`, { index });
    }
    if (typeof timestampMs !== 'number' || !Number.isSafeInteger(timestampMs) || timestampMs < 0) {
        fail('invalid-input', `a group history candidate at index ${index} needs an epoch-millisecond timestampMs`, { index });
    }
    if (!isRecord(content)) {
        fail('invalid-input', `a group history candidate at index ${index} needs a content object`, { index });
    }
    // fix2229 (HB-795 addendum 152): a candidate stating
    // acknowledged:false beside lawful fields — or
    // content carrying a definitive refusal beside its
    // message — still selected for the share; only the
    // candidate's own boolean error flag judged before.
    // The refusal takes this site's invalid-input
    // verdict (error:true keeps its recorded skip).
    if (acknowledged === false || hasDefinitiveFields(content)) {
        fail('invalid-input', `a group history candidate at index ${index} carries a definitive refusal beside its material`, { index });
    }
    for (const [field, flag] of [
        ['error', error],
        ['pinned', pinned]
    ]) {
        if (flag !== undefined && typeof flag !== 'boolean') {
            fail('invalid-input', `a group history candidate at index ${index} states a non-boolean ${field}`, { index, field });
        }
    }
    if (expiresAtMs !== undefined && (typeof expiresAtMs !== 'number' || !Number.isSafeInteger(expiresAtMs) || expiresAtMs < 0)) {
        fail('invalid-input', `a group history candidate at index ${index} states an unreadable expiresAtMs`, { index });
    }
    return {
        id: id,
        participant: participant,
        fromMe: fromMe,
        timestampMs: timestampMs,
        content: content,
        ...(error !== undefined ? { error: error } : {}),
        ...(pinned !== undefined ? { pinned: pinned } : {}),
        ...(expiresAtMs !== undefined ? { expiresAtMs: expiresAtMs } : {})
    };
};
const reqCandidates = (value) => {
    let isArray = false;
    try {
        isArray = Array.isArray(value);
    }
    catch {
        isArray = false;
    }
    if (!isArray) {
        fail('invalid-input', 'group history candidates must be an array');
    }
    // fix2229 (HB-795 addendum 152): the candidate list
    // itself carrying a definitive refusal beside lawful
    // entries still selected from a failed reading.
    if (hasDefinitiveFields(value)) {
        fail('invalid-input', 'group history candidates carry a definitive refusal beside their entries');
    }
    // HB-982 addendum 186 (fix1544): the snapshot read
    // every index through .map with no examined bound —
    // a 200,000-candidate host array was read and
    // validated whole for a 100-message selection, and
    // an index accessor that throws escaped as a raw
    // Error without a code. The length pins once under
    // a guard, at most GROUP_HISTORY_MAX_CANDIDATES_EXAMINED
    // entries are read (each under the same guard), and
    // a read failure is this site's structured verdict.
    const list = value;
    let length;
    try {
        length = list.length;
    }
    catch {
        return fail('invalid-input', 'group history candidates could not be read (an accessor threw)');
    }
    if (!Number.isSafeInteger(length) || length < 0) {
        fail('invalid-input', 'group history candidates must be an array');
    }
    const examined = Math.min(length, exports.GROUP_HISTORY_MAX_CANDIDATES_EXAMINED);
    const candidates = [];
    for (let index = 0; index < examined; index += 1) {
        let entry;
        try {
            entry = list[index];
        }
        catch {
            return fail('invalid-input', `a group history candidate at index ${index} could not be read (an accessor threw)`, { index });
        }
        candidates.push(reqCandidate(entry, index));
    }
    // HB-982 addendum 200 (fix1669): the examined walk trusts
    // the one-read length claim — a list under-claiming its
    // length hid the candidates past the claim from selection
    // entirely. When the claim sits below the examined cap,
    // an entry readable at the claimed end proves it false
    // and refuses; at the cap the tail is unexamined by
    // design, claim or not.
    if (length < exports.GROUP_HISTORY_MAX_CANDIDATES_EXAMINED) {
        let beyond;
        try {
            beyond = list[length];
        }
        catch {
            return fail('invalid-input', 'group history candidates could not be read (an accessor threw)');
        }
        if (beyond !== undefined) {
            fail('invalid-input', 'group history candidates understate their length');
        }
    }
    return candidates;
};
const reqNowMs = (value) => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        fail('invalid-input', 'group history selection needs an epoch-millisecond nowMs');
    }
    return value;
};
/**
 * Unwrap the forward chain to the inner content, mirroring
 * effectiveContentKindOf's bounded, guarded walk. An
 * unreadable wrapper answers readable=false; a kind read
 * that throws leaves the current layer judged.
 */
const unwrapForwardContent = (content) => {
    let unwrapped = content;
    for (let depth = 0; depth <= 32; depth += 1) {
        let isArray = false;
        try {
            isArray = Array.isArray(unwrapped);
        }
        catch {
            return { readable: false, unwrapped };
        }
        if (unwrapped === null || typeof unwrapped !== 'object' || isArray) {
            break;
        }
        let layerKind;
        try {
            layerKind = (0, message_proto_js_1.contentKindOf)(unwrapped);
        }
        catch {
            break;
        }
        if (layerKind !== 'forward') {
            break;
        }
        let next;
        try {
            const forward = unwrapped['forward'];
            next =
                forward !== null && typeof forward === 'object' && !Array.isArray(forward)
                    ? forward['content']
                    : undefined;
        }
        catch {
            return { readable: false, unwrapped };
        }
        if (next === undefined) {
            break;
        }
        unwrapped = next;
    }
    return { readable: true, unwrapped };
};
/**
 * Whether one candidate may share at all (HB-795
 * addendum 90): a post shape (add-on/protocol kinds
 * excluded, judged through forward layers), never
 * view-once, never group-status, never errored, never an
 * expired disappearing message.
 */
const isShareable = (candidate, nowMs) => {
    if (candidate.error === true) {
        return false;
    }
    if (candidate.expiresAtMs !== undefined && candidate.expiresAtMs <= nowMs) {
        return false;
    }
    let kind;
    try {
        kind = (0, content_js_1.effectiveContentKindOf)(candidate.content);
    }
    catch {
        return false;
    }
    if ((0, message_proto_js_1.isGroupStatusAddonKind)(kind)) {
        return false;
    }
    if (kind.includes('viewOnce') || kind.includes('ViewOnce')) {
        return false;
    }
    try {
        if ((0, content_js_1.groupStatusOf)(candidate.content)) {
            return false;
        }
    }
    catch {
        return false;
    }
    // HB-795 addendum 122 (fix1694): the viewOnce read
    // judges the unwrapped inner content — the kind
    // above already unwraps the forward chain, but the
    // slot read named the top level, where a forwarded
    // image has no 'image' slot, so forwarded view-once
    // media shared while direct view-once media did
    // not. An unreadable wrapper is not shareable.
    const { readable, unwrapped } = unwrapForwardContent(candidate.content);
    if (!readable) {
        return false;
    }
    // HB-1004 addendum 387 (fix1637): this inner read ran
    // bare between guarded reads — a slot getter answering
    // the kind read and throwing here made the total
    // selection throw raw instead of skipping.
    let inner;
    try {
        inner = unwrapped[kind];
    }
    catch {
        return false;
    }
    if (isRecord(inner)) {
        let viewOnce;
        try {
            viewOnce = inner['viewOnce'];
        }
        catch {
            return false;
        }
        if (viewOnce === true) {
            return false;
        }
    }
    return true;
};
const MEDIA_KINDS = new Set(['image', 'video', 'audio', 'document', 'sticker', 'stickerAudio']);
/**
 * Select the messages one history share carries (HB-795
 * addendum 90): shareable candidates inside the 30-day
 * window, deduplicated by id:participant:fromMe (first
 * occurrence wins), newest 100 kept, answered in
 * chronological order.
 */
const selectGroupHistoryMessages = (candidates, nowMs) => {
    const now = reqNowMs(nowMs);
    const windowStart = now - exports.GROUP_HISTORY_WINDOW_MS;
    const seen = new Set();
    const selected = [];
    for (const candidate of reqCandidates(candidates)) {
        if (candidate.timestampMs < windowStart || candidate.timestampMs > now) {
            continue;
        }
        if (!isShareable(candidate, now)) {
            continue;
        }
        // HB-795 addendum 109 (fix1505): the dedupe key is a
        // structured tuple, and the participant component
        // folds to its identity key — the old
        // `id:participant:fromMe` string split one sender
        // across device/hosted spellings (the same message
        // selected twice) and collided distinct pairs at
        // the ':' separator (id `a:b` + participant `c`
        // against id `a` + participant `b:c`, suppressing
        // a different message from the share).
        const key = JSON.stringify([candidate.id, (0, identity_js_1.userIdentityKeyOf)(candidate.participant), candidate.fromMe]);
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        selected.push(candidate);
        // HB-982 addendum 186 (fix1544): the selection
        // window stays bounded during the scan — only
        // the newest GROUP_HISTORY_MAX_MESSAGES can
        // survive the final slice, so past a working
        // window the oldest surplus drops instead of
        // the whole examined set being retained and
        // sorted. The seen set is bounded by the
        // examined cap on reqCandidates.
        if (selected.length >= exports.GROUP_HISTORY_MAX_MESSAGES * 8) {
            selected.sort((a, b) => b.timestampMs - a.timestampMs);
            selected.length = exports.GROUP_HISTORY_MAX_MESSAGES * 2;
        }
    }
    selected.sort((a, b) => a.timestampMs - b.timestampMs);
    return selected.slice(-exports.GROUP_HISTORY_MAX_MESSAGES);
};
exports.selectGroupHistoryMessages = selectGroupHistoryMessages;
/**
 * Select the pinned ride-along (HB-795 addendum 90): at
 * most one pinned, non-media, shareable message from
 * OUTSIDE the selection window — the newest such pin —
 * so a long-lived pin survives a history share that the
 * window alone would drop.
 */
const selectOutOfWindowPinnedMessages = (candidates, nowMs) => {
    const now = reqNowMs(nowMs);
    const windowStart = now - exports.GROUP_HISTORY_WINDOW_MS;
    let newest;
    for (const candidate of reqCandidates(candidates)) {
        if (candidate.pinned !== true || candidate.timestampMs >= windowStart) {
            continue;
        }
        if (!isShareable(candidate, now)) {
            continue;
        }
        let kind;
        try {
            kind = (0, content_js_1.effectiveContentKindOf)(candidate.content);
        }
        catch {
            continue;
        }
        if (MEDIA_KINDS.has(kind)) {
            continue;
        }
        if (newest === undefined || candidate.timestampMs > newest.timestampMs) {
            newest = candidate;
        }
    }
    return newest === undefined ? [] : [newest];
};
exports.selectOutOfWindowPinnedMessages = selectOutOfWindowPinnedMessages;
/**
 * Build the poll add-option lists for a selection (HB-795
 * addendum 90): one list per selected poll creation,
 * naming the poll message and its options in stated
 * order, deduplicated — the list a history receiver
 * renders the poll from.
 */
const buildPollAddOptionLists = (selected) => {
    const lists = [];
    for (const candidate of reqCandidates(selected)) {
        let kind;
        try {
            kind = (0, content_js_1.effectiveContentKindOf)(candidate.content);
        }
        catch {
            continue;
        }
        if (kind !== 'pollCreation') {
            continue;
        }
        // HB-795 addendum 129 (fix1791): the kind above
        // unwraps the forward chain, so the pollCreation
        // slot is read on the unwrapped inner content —
        // the top level of a forwarded poll has no such
        // slot and produced no list. HB-1004 addendum 387
        // (fix1637): the bare inner read let a throwing
        // pollCreation getter escape raw instead of
        // skipping the poll.
        const { readable, unwrapped } = unwrapForwardContent(candidate.content);
        if (!readable) {
            continue;
        }
        let inner;
        try {
            inner = unwrapped['pollCreation'];
        }
        catch {
            continue;
        }
        if (!isRecord(inner)) {
            continue;
        }
        // fix2341 (HB-795 addendum 157): a pollCreation
        // record carrying a definitive refusal field beside
        // its lawful name/options stated the poll was not
        // issued — it builds no list, like a ghost poll.
        if (hasDefinitiveFields(inner)) {
            continue;
        }
        let name;
        let options;
        try {
            name = inner['name'];
            options = inner['options'];
        }
        catch {
            continue;
        }
        // HB-982 addendum 187 (fix1546): the poll name
        // and its options rode unbounded — one candidate
        // carried 5,000 options and a 100,000-char name
        // whole into the add-option list. A list states
        // at most the content catalog's poll bound
        // (GROUP_HISTORY_MAX_POLL_OPTIONS) with name and
        // option text within the poll text cap; a poll
        // past either bound is not a list a receiver can
        // render, so it is skipped like the malformed
        // shapes above. The options read is index-guarded
        // and examined-bounded, so a throwing accessor
        // skips the poll instead of escaping raw.
        let optionsIsArray = false;
        try {
            optionsIsArray = Array.isArray(options);
        }
        catch {
            optionsIsArray = false;
        }
        // fix2341: the options array takes the same
        // definitive judgement as the record above.
        if (optionsIsArray && hasDefinitiveFields(options)) {
            continue;
        }
        if (typeof name !== 'string' || name.length > exports.GROUP_HISTORY_MAX_POLL_TEXT_LENGTH || !optionsIsArray) {
            continue;
        }
        const optionList = options;
        let optionsLength;
        try {
            optionsLength = optionList.length;
        }
        catch {
            continue;
        }
        if (!Number.isSafeInteger(optionsLength) || optionsLength < 0) {
            continue;
        }
        const cleanOptions = [];
        const seenOptions = new Set();
        let pollReadable = true;
        // HB-795 addendum 117 (fix1640): the bound was judged
        // from the claimed length — a 100-option list
        // claiming 2 built a truncated 2-option list. The
        // walk counts examined entries itself and probes
        // presence past the claimed length, so the claim
        // cannot shrink the bound.
        let examinedOptions = 0;
        for (let index = 0; examinedOptions < exports.GROUP_HISTORY_MAX_POLL_OPTIONS * 64; index += 1) {
            if (index >= optionsLength) {
                let present;
                try {
                    present = Object.hasOwn(optionList, index);
                }
                catch {
                    pollReadable = false;
                    break;
                }
                if (!present) {
                    break;
                }
            }
            examinedOptions += 1;
            let option;
            try {
                option = optionList[index];
            }
            catch {
                pollReadable = false;
                break;
            }
            if (typeof option === 'string' && option.length > 0 && option.length <= exports.GROUP_HISTORY_MAX_POLL_TEXT_LENGTH && !seenOptions.has(option)) {
                seenOptions.add(option);
                cleanOptions.push(option);
            }
        }
        if (!pollReadable || cleanOptions.length > exports.GROUP_HISTORY_MAX_POLL_OPTIONS) {
            continue;
        }
        lists.push({ pollMessageId: candidate.id, name, options: cleanOptions });
    }
    return lists;
};
exports.buildPollAddOptionLists = buildPollAddOptionLists;
/**
 * Compress one history payload with zlib (RFC 1950, the
 * recorded bundle compression). The payload is the
 * caller's serialized selection; the wire bundle that
 * would carry it is deferred (see buildGroupHistoryBundle).
 */
const compressGroupHistory = (payload) => {
    // fix2229 (HB-795 addendum 152): bytes carrying a
    // definitive refusal beside the payload still
    // compressed for the share.
    if (hasDefinitiveFields(payload)) {
        fail('invalid-input', 'compressGroupHistory payload carries a definitive refusal beside its bytes');
    }
    if (!isBytes(payload) || (0, safe_render_js_1.intrinsicByteLength)(payload) === 0) {
        fail('invalid-input', 'compressGroupHistory requires a non-empty Uint8Array payload');
    }
    if ((0, safe_render_js_1.intrinsicByteLength)(payload) > exports.GROUP_HISTORY_MAX_PLAIN_BYTES) {
        fail('invalid-input', 'a group history payload exceeds the plain-size bound');
    }
    return new Uint8Array((0, node_zlib_1.deflateSync)(Buffer.from((0, safe_render_js_1.copyIntrinsicBytes)(payload))));
};
exports.compressGroupHistory = compressGroupHistory;
/** Open one zlib history payload; corrupt bytes refuse structured, never partial. */
const decompressGroupHistory = (payload) => {
    // fix2229 (HB-795 addendum 152): bytes carrying a
    // definitive refusal beside the payload still opened
    // as a lawful history bundle.
    if (hasDefinitiveFields(payload)) {
        fail('invalid-input', 'decompressGroupHistory payload carries a definitive refusal beside its bytes');
    }
    if (!isBytes(payload) || (0, safe_render_js_1.intrinsicByteLength)(payload) === 0) {
        fail('invalid-input', 'decompressGroupHistory requires a non-empty Uint8Array payload');
    }
    // fix2076 (HB-982 addendum 241): the compressed length is
    // capped before the copy — a valid zlib stream padded to
    // 20 MB was copied whole and opened normally, so the
    // plain-size bound never bounded input-side work/memory.
    if ((0, safe_render_js_1.intrinsicByteLength)(payload) > exports.GROUP_HISTORY_MAX_COMPRESSED_BYTES) {
        fail('invalid-input', 'a compressed group history payload exceeds the compressed-size bound');
    }
    try {
        const opened = (0, node_zlib_1.inflateSync)(Buffer.from((0, safe_render_js_1.copyIntrinsicBytes)(payload)), { maxOutputLength: exports.GROUP_HISTORY_MAX_PLAIN_BYTES });
        return new Uint8Array(opened);
    }
    catch {
        return fail('decompress-failed', 'a group history payload did not inflate (corrupt bytes or past the plain-size bound)');
    }
};
exports.decompressGroupHistory = decompressGroupHistory;
/**
 * fix2075 (HB-849 addendum 38): the retry verdict keys only
 * canonical user addresses — a group/newsletter/'0@…' spelling
 * stated on both sides used to authorize itself (and as an
 * ownId), a fail-open verdict over a non-user identity, while
 * a leading-zero recipient never matched its canonical
 * requester. The key is the user-pn/user-lid class with the
 * leading zeros dropped and a non-zero decimal userpart;
 * anything else states no key and the verdict fails closed.
 * A device suffix still folds to the account, as before.
 */
const addressKeyOf = (jid) => {
    const kind = (0, identity_js_1.classifyAddress)(jid);
    if (kind !== 'user-pn' && kind !== 'user-lid') {
        return undefined;
    }
    const parsed = (0, jid_js_1.parseJid)(jid);
    if (parsed === undefined || !/^[0-9]+$/.test(parsed.user)) {
        return undefined;
    }
    const user = parsed.user.replace(/^0+(?=[0-9])/, '');
    if (!/^[1-9][0-9]{0,31}$/.test(user)) {
        return undefined;
    }
    return `${user}@${(0, identity_js_1.foldedUserServer)(parsed.server)}`;
};
const addressForms = (jid, alternatesOf) => {
    const forms = new Set();
    if (jid === undefined || jid.length === 0) {
        return forms;
    }
    const ownKey = addressKeyOf(jid);
    if (ownKey !== undefined) {
        forms.add(ownKey);
    }
    if (alternatesOf !== undefined) {
        // fix2340 (HB-849 addendum 41): a hook carrying a
        // definitive refusal field beside its lawful answer
        // was never issued — no address form stands on it,
        // not even the address's own key, so the verdict
        // fails closed.
        if (hasDefinitiveFields(alternatesOf)) {
            return new Set();
        }
        // HB-1004 addendum 354 (fix1506): the hook's answer
        // is host data — only an array is iterated. A
        // non-iterable answer (42, null, an object) used
        // to throw a raw TypeError out of this predicate,
        // even for a requester matching the recipient
        // directly, and a string answer iterated per
        // character into a silent false verdict. Anything
        // but an array states no alternates: fail closed,
        // never throw. The snapshot runs under the same
        // guard, so a hostile element getter cannot
        // escape raw either.
        // HB-1004 addendum 359 (fix1545): the snapshot
        // copied the whole answer — a 500,000-entry
        // alternates array was materialised whole for
        // one verdict. At most
        // GROUP_HISTORY_MAX_ALTERNATES_EXAMINED entries
        // are read by index under the same guard; a
        // throwing length or index states no further
        // alternates.
        let answered;
        try {
            const raw = alternatesOf(jid);
            if (Array.isArray(raw)) {
                answered = raw;
            }
        }
        catch {
            answered = undefined;
        }
        // fix2340: an alternates array carrying a definitive
        // refusal field beside lawful entries states the
        // linkage was not issued — no address form stands
        // on it, so the verdict fails closed.
        if (answered !== undefined && hasDefinitiveFields(answered)) {
            return new Set();
        }
        if (answered !== undefined) {
            let length;
            try {
                length = answered.length;
            }
            catch {
                length = 0;
            }
            const examined = Number.isSafeInteger(length) && length > 0 ? Math.min(length, exports.GROUP_HISTORY_MAX_ALTERNATES_EXAMINED) : 0;
            for (let index = 0; index < examined; index += 1) {
                let alternate;
                try {
                    alternate = answered[index];
                }
                catch {
                    break;
                }
                if (typeof alternate === 'string' && alternate.length > 0) {
                    const alternateKey = addressKeyOf(alternate);
                    if (alternateKey !== undefined) {
                        forms.add(alternateKey);
                    }
                }
            }
        }
    }
    return forms;
};
/**
 * The recorded history retry authorization (HB-795
 * addendum 90): a retry bundle is served only to the
 * bundle's recipient or to an own device — the requester
 * must match the recipient or one of our own ids, in any
 * linked PN/LID or hosted spelling. Everyone else is
 * refused before any session work; this predicate is the
 * whole verdict, pure and total.
 */
const authorizeGroupHistoryRetry = (input) => {
    if (!isRecord(input)) {
        return false;
    }
    // fix2340 (HB-849 addendum 41): an input carrying a
    // definitive refusal field beside its lawful addresses
    // was never issued — the authorization verdict must
    // not stand on it, so it fails closed like a stranger.
    if (hasDefinitiveFields(input)) {
        return false;
    }
    const read = (field) => {
        try {
            return input[field];
        }
        catch {
            return undefined;
        }
    };
    const recipient = read('bundleRecipient');
    const requester = read('requester');
    if (typeof recipient !== 'string' || recipient.length === 0 || typeof requester !== 'string' || requester.length === 0) {
        return false;
    }
    const alternatesOf = read('alternatesOf');
    const alternates = typeof alternatesOf === 'function' ? alternatesOf : undefined;
    const requesterKey = addressKeyOf(requester);
    if (requesterKey === undefined) {
        return false;
    }
    if (addressForms(recipient, alternates).has(requesterKey)) {
        return true;
    }
    const ownId = read('ownId');
    const ownLid = read('ownLid');
    if (typeof ownId === 'string' && addressForms(ownId, alternates).has(requesterKey)) {
        return true;
    }
    if (typeof ownLid === 'string' && addressForms(ownLid, alternates).has(requesterKey)) {
        return true;
    }
    return false;
};
exports.authorizeGroupHistoryRetry = authorizeGroupHistoryRetry;
/**
 * DEFERRED: the history bundle's wire construction (HB-795
 * addendum 90). The bundle proto's field numbers, the
 * reporting node's stanza shape and the reporting-token
 * derivation are not recorded, so no bundle bytes are
 * fabricated here. The recorded halves — selection,
 * pinned ride-along, poll lists, zlib compression and
 * retry authorization — are allocated above; a caller
 * holding the missing shapes builds on them.
 */
const buildGroupHistoryBundle = () => fail('deferred-wire-shape', 'the group history bundle wire shape is not recorded (bundle proto fields, reporting node, reporting token), so no bundle is fabricated for it', { surface: 'group-history-bundle', missing: ['bundle-proto-fields', 'reporting-node', 'reporting-token'] });
exports.buildGroupHistoryBundle = buildGroupHistoryBundle;
//# sourceMappingURL=group-history.js.map