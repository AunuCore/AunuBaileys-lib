"use strict";
// Newsletter poll vote (D-1487-H) — LOCAL surface, wire DEFERRED.
//
// Recorded facts this module implements (spec fragment
// spec/catalog-fragments/p2-runtime.md, entry H, written before this
// code): the surface name `newsletterVotePoll` exists on the
// newsletter (channel) surface, next to the other channel
// operations. That is the whole of the recorded fact set.
//
// NOT recorded, and therefore NOT invented here: any Mex query id,
// data path, stanza shape, or ack shape for a newsletter poll vote.
// This module invents none of them. Following the BanChecker
// precedent, the local surface validates the vote completely at the
// boundary (newsletter address, poll message identity, non-empty
// option selection) and sends only through a caller-injected port;
// without a port the vote refuses structurally with
// 'runtime/newsletter-vote-no-transport'. The wire surface stays
// DEFERRED until its facts are recorded.
Object.defineProperty(exports, "__esModule", { value: true });
exports.NewsletterVotePoll = void 0;
const identity_js_1 = require("../identity/identity.js");
const jid_js_1 = require("../kernel/codec/jid.js");
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const thenable_js_1 = require("../kernel/thenable.js");
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`runtime/${code}`, message, context);
};
// HB-1004 addendum 256: instanceof runs getPrototypeOf on
// the caught value, which throws afresh on a revoked proxy
// inside the catch that exists to produce the structured
// verdict. A value that cannot answer its own prototype is
// not a KernelError.
const isKernelErrorValue = (error) => {
    try {
        return error instanceof errors_js_1.KernelError;
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 255: Array.isArray itself throws on a
// revoked proxy; the shape probe is guarded so a revoked
// host value takes the site's structured refusal.
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 255 (liveness twin): a typeof verdict
// accepts a revoked callable as a live port; a function
// that cannot answer its own prototype is not live.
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
// HB-1004 addendum 143: read one host/port-supplied field,
// converting a throwing getter into the structured refusal.
const hostRead = (read, code) => {
    try {
        return read();
    }
    catch (error) {
        if (isKernelErrorValue(error)) {
            throw error;
        }
        return fail(code, 'newsletter poll vote input could not be read (an accessor threw)');
    }
};
// fix2491 (HB-975 addendum 126): the definitive failure
// fields — acknowledged false, or a non-empty
// error/errors — beside lawful material mark that
// material's read as failed. A throwing accessor is a
// failure verdict.
const hasDefinitiveFailureFields = (value) => {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
        return false;
    }
    try {
        const record = value;
        if (record.acknowledged === false) {
            return true;
        }
        const isRefusal = (field) => field !== undefined && field !== null && field !== false && field !== 0 && field !== '' && !(Array.isArray(field) && field.length === 0);
        return isRefusal(record.error) || isRefusal(record.errors);
    }
    catch {
        return true;
    }
};
const MAX_VOTE_OPTIONS = 64;
/** HB-982 addendum 151: identifier length cap, the clean-identifier bound every sibling surface carries. */
const MAX_VOTE_ID_LENGTH = 256;
/** HB-982 addendum 151: option-name length cap — a 5000-char option name rode to the port and the receipt whole. */
const MAX_VOTE_OPTION_LENGTH = 1024;
/**
 * HB-729 addendum 38: options and vote inputs take a
 * closed key set — a typo (`nwo`, `serverID`) used to
 * pass silently and drop what it named, and an array
 * passed as the options record. Unknown keys refuse.
 */
const rejectUnknownVoteKeys = (record, known, what, code) => {
    let keys;
    try {
        keys = Object.keys(record);
    }
    catch {
        return fail(code, `${what} could not be read (an accessor threw)`);
    }
    for (const key of keys) {
        if (!known.has(key)) {
            // HB-1018 addendum 124: cap through the kernel renderer so a
            // slice between surrogate halves drops whole, never U+FFFD.
            fail(code, `${what} received an unrecognised key: ${(0, safe_render_js_1.sliceWellFormed)(key, 512)}`);
        }
    }
};
const VOTE_OPTION_KEYS = new Set(['now']);
const VOTE_INPUT_KEYS = new Set(['serverId', 'id', 'options']);
/** HB-974 addendum 15: epoch-millisecond ceiling (year 2100) for the receipt clock. */
const MAX_EPOCH_MS = 4_102_444_800_000;
/**
 * HB-1018 addendum 9: the length-only guards let a whitespace-only
 * serverId/id reach the port and the receipt as the poll identity,
 * and a whitespace-only option as a selected option. Identifiers
 * refuse whitespace anywhere; an option name refuses only a
 * trim-empty value (internal spaces stay legal).
 */
const reqNonBlank = (value, message) => {
    // HB-1018 addendum 52: control/C1/bidi/zero-width characters
    // are not option-name content either.
    // HB-982 addendum 151: the option name takes the
    // length cap too.
    if (typeof value !== 'string' || value.length > MAX_VOTE_OPTION_LENGTH || value.trim().length === 0 || /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value)) {
        fail('newsletter-vote-invalid-input', message);
    }
    return value;
};
const reqNonBlankId = (value, message) => {
    // HB-982 addendum 151: the identifier takes the
    // clean-identifier length cap.
    if (typeof value !== 'string' || value.length === 0 || value.length > MAX_VOTE_ID_LENGTH || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value)) {
        fail('newsletter-vote-invalid-input', message);
    }
    return value;
};
/**
 * HB-849 addendum 14: the vote target checked only its domain, so
 * '00123@newsletter' and 'abc@newsletter' reached the port and the
 * receipt as ghost channels. The target canonicalises like every
 * other channel boundary: a bare digit id keys as its channel
 * address, leading zeros and a device suffix drop, and a value
 * naming no canonical channel (non-digit userpart, more than 32
 * digits, another domain) is refused.
 */
const canonicalNewsletterJid = (value) => {
    if (typeof value !== 'string' || value.length === 0 || value.length > 256 || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value)) {
        return fail('newsletter-vote-invalid-target', 'a newsletter poll vote needs a newsletter address', { jid: (0, errors_js_1.safeStringify)(value) });
    }
    if (/^\d+$/.test(value)) {
        const user = value.replace(/^0+(?=\d)/, '');
        if (!/^(?:0|[1-9][0-9]{0,31})$/.test(user)) {
            return fail('newsletter-vote-invalid-target', 'a newsletter poll vote needs a newsletter address', { jid: (0, errors_js_1.safeStringify)(value) });
        }
        return `${user}@newsletter`;
    }
    const parsed = (0, identity_js_1.classifyAddress)(value) === 'newsletter' ? (0, jid_js_1.parseJid)(value) : undefined;
    const user = parsed !== undefined && /^\d+$/.test(parsed.user) ? parsed.user.replace(/^0+(?=\d)/, '') : '';
    if (!/^(?:0|[1-9][0-9]{0,31})$/.test(user)) {
        return fail('newsletter-vote-invalid-target', 'a newsletter poll vote needs a newsletter address', { jid: (0, errors_js_1.safeStringify)(value) });
    }
    return `${user}@newsletter`;
};
/**
 * Newsletter poll voter with an injectable send port. One instance,
 * no module-level state. Without a port, votes refuse structurally —
 * the wire shape is not recorded in this tree.
 */
class NewsletterVotePoll {
    now;
    sendVote;
    constructor(sendVote, options = {}) {
        // HB-975 addendum 66: the send port was never judged
        // at construction — sendVote: 42 constructed cleanly
        // and failed at vote() time as a port failure. A
        // present port must be a live function (a revoked
        // callable is a dead port wearing a function's
        // typeof); null keeps the HB-830 absent treatment.
        const sendVoteValue = sendVote;
        // fix2491 (HB-975 addendum 126): a sendVote/now
        // function carrying definitive failure fields is a
        // port/clock read marked failed, not wiring to bind.
        if (sendVoteValue !== undefined && sendVoteValue !== null && (hasDefinitiveFailureFields(sendVoteValue) || !isLiveFunction(sendVoteValue))) {
            fail('newsletter-vote-invalid-options', 'NewsletterVotePoll sendVote must be a function when supplied');
        }
        this.sendVote = (sendVoteValue ?? undefined);
        // HB-830: a null options argument is treated like an
        // omitted one (the default only covers undefined, so null
        // used to throw a raw TypeError reading .now).
        // HB-830 add. 1: a PRESENT but non-function `now` slipped
        // past the ?? the same way and threw a raw TypeError at
        // vote() time — validate it at the boundary instead, with
        // a structured error (mirroring the HB-676 add. 11 guard
        // for injected sleep functions). A null `now` keeps the
        // HB-830 treatment (absent -> Date.now).
        // HB-729 addendum 38: an array is not an options
        // record, and unknown option keys refuse.
        if (options !== undefined && options !== null) {
            if (hasDefinitiveFailureFields(options) || typeof options !== 'object' || isArrayValue(options)) {
                fail('newsletter-vote-invalid-options', 'NewsletterVotePoll options must be an object when present');
            }
            rejectUnknownVoteKeys(options, VOTE_OPTION_KEYS, 'NewsletterVotePoll options', 'newsletter-vote-invalid-options');
        }
        const now = hostRead(() => options?.now, 'newsletter-vote-invalid-options');
        // HB-1004 addendum 386 (fix1636): typeof alone accepted
        // a revoked callable as the clock — construction
        // passed and every vote failed clock-failed. The
        // slot takes the sendVote liveness verdict.
        if (now !== undefined && now !== null && (hasDefinitiveFailureFields(now) || !isLiveFunction(now))) {
            fail('newsletter-vote-invalid-options', 'NewsletterVotePoll now must be a function when supplied');
        }
        this.now = now ?? Date.now;
    }
    /** Validate and cast one vote on a newsletter poll message. */
    async vote(jid, input) {
        const channelJid = canonicalNewsletterJid(jid);
        if (hasDefinitiveFailureFields(input) || !input || typeof input !== 'object' || isArrayValue(input)) {
            fail('newsletter-vote-invalid-input', 'a newsletter poll vote requires an input object');
        }
        const record = input;
        rejectUnknownVoteKeys(record, VOTE_INPUT_KEYS, 'newsletter poll vote input', 'newsletter-vote-invalid-input');
        const serverId = hostRead(() => record['serverId'], 'newsletter-vote-invalid-input');
        const id = hostRead(() => record['id'], 'newsletter-vote-invalid-input');
        if (serverId !== undefined) {
            reqNonBlankId(serverId, 'serverId must be a non-empty string when present');
        }
        if (id !== undefined) {
            reqNonBlankId(id, 'id must be a non-empty string when present');
        }
        if (serverId === undefined && id === undefined) {
            fail('newsletter-vote-invalid-input', 'a newsletter poll vote needs the poll message identity (serverId or id)');
        }
        const options = hostRead(() => record['options'], 'newsletter-vote-invalid-input');
        // fix2491 (HB-975 addendum 126): a selected-options
        // array carrying definitive failure fields refuses
        // before anything reaches the port.
        if (hasDefinitiveFailureFields(options) || !isArrayValue(options)) {
            fail('newsletter-vote-invalid-input', `a newsletter poll vote needs between 1 and ${MAX_VOTE_OPTIONS} selected options`, {
                count: -1
            });
        }
        const optionsLength = hostRead(() => options.length, 'newsletter-vote-invalid-input');
        if (!Number.isSafeInteger(optionsLength) || optionsLength < 0) {
            fail('newsletter-vote-invalid-input', 'newsletter poll vote options could not be read (an accessor threw)');
        }
        if (optionsLength > MAX_VOTE_OPTIONS * 64) {
            fail('newsletter-vote-invalid-input', `a newsletter poll vote needs between 1 and ${MAX_VOTE_OPTIONS} selected options`, {
                count: optionsLength
            });
        }
        // HB-1004 addenda 37 + 41: snapshot the elements exactly
        // once (bounded by the cap) and validate the snapshot.
        // Validating the live list and spreading it again let a
        // getter element reach the port and the receipt as '' or
        // a number the plain form of which is refused above.
        // HB-982 addendum 62: validation and dedupe run during
        // the walk and the cap counts unique selected options —
        // capping the raw snapshot first refused 65 copies of
        // one option although the vote selects one. A separate
        // examined budget keeps a lying iterator bounded.
        const optionsSnapshot = [];
        const seenOptions = new Set();
        let examinedOptions = 0;
        try {
            for (const option of options) {
                examinedOptions++;
                if (examinedOptions > MAX_VOTE_OPTIONS * 64) {
                    fail('newsletter-vote-invalid-input', `a newsletter poll vote needs between 1 and ${MAX_VOTE_OPTIONS} selected options`, {
                        count: examinedOptions
                    });
                }
                const optionName = reqNonBlank(option, 'every selected option must be a non-empty string');
                if (seenOptions.has(optionName)) {
                    continue;
                }
                if (optionsSnapshot.length >= MAX_VOTE_OPTIONS) {
                    fail('newsletter-vote-invalid-input', `a newsletter poll vote needs between 1 and ${MAX_VOTE_OPTIONS} selected options`, {
                        count: optionsSnapshot.length + 1
                    });
                }
                seenOptions.add(optionName);
                optionsSnapshot.push(optionName);
            }
        }
        catch (error) {
            if (isKernelErrorValue(error)) {
                throw error;
            }
            fail('newsletter-vote-invalid-input', 'newsletter poll vote options could not be read (an accessor threw)');
        }
        if (optionsSnapshot.length === 0) {
            fail('newsletter-vote-invalid-input', `a newsletter poll vote needs between 1 and ${MAX_VOTE_OPTIONS} selected options`, {
                count: 0
            });
        }
        // HB-795 add. 26: one option selected twice reached
        // the transport and the receipt twice. Selected
        // options are a set — first copy wins.
        const uniqueOptions = [...new Set(optionsSnapshot)];
        if (this.sendVote === undefined) {
            fail('newsletter-vote-no-transport', 'no newsletter vote transport is configured: the wire shape of a newsletter poll vote is not recorded in this tree, so a send port must be injected');
        }
        // HB-974 addendum 15: snapshot and validate the clock
        // BEFORE the port runs. The receipt used to read the
        // clock after a successful vote, so a throwing clock
        // escaped as a raw Error with the vote already cast —
        // a retry then voted twice — and a negative or NaN
        // reading rode into the receipt verbatim. A clock
        // that cannot answer an epoch-millisecond safe
        // integer refuses the vote before anything is sent.
        let sentAt;
        try {
            sentAt = this.now();
        }
        catch (error) {
            return fail('newsletter-vote-clock-failed', 'the newsletter vote clock failed', {
                reason: (0, errors_js_1.safeErrorMessage)(error)
            });
        }
        if (!Number.isSafeInteger(sentAt) || sentAt < 0 || sentAt > MAX_EPOCH_MS) {
            fail('newsletter-vote-clock-failed', 'the newsletter vote clock answered outside the epoch-millisecond domain');
        }
        const vote = {
            jid: channelJid,
            options: [...uniqueOptions]
        };
        if (typeof serverId === 'string') {
            vote.serverId = serverId;
        }
        if (typeof id === 'string') {
            vote.id = id;
        }
        let raw;
        try {
            raw = await (0, thenable_js_1.adoptThenable)(this.sendVote(vote));
        }
        catch (error) {
            return fail('newsletter-vote-failed', 'the newsletter vote port failed', {
                reason: (0, errors_js_1.safeErrorMessage)(error)
            });
        }
        if (raw !== undefined && (typeof raw !== 'object' || raw === null || isArrayValue(raw))) {
            fail('newsletter-vote-invalid-response', 'the newsletter vote port answered with a malformed result');
        }
        // HB-728: the port's `acknowledged` field was never read, so a
        // vote the port explicitly declined still produced a success
        // receipt. An explicit `acknowledged: false` is a failed vote,
        // not a cast one; `true` and a void answer keep the old receipt.
        const acknowledged = raw !== undefined ? hostRead(() => raw.acknowledged, 'newsletter-vote-invalid-response') : undefined;
        // HB-728 addendum 1: only the boolean false refused —
        // a non-boolean refusal value (0, 'false', '') from a
        // JSON-ish port fabricated a success receipt. A
        // present acknowledged must be boolean; absent stays
        // the void-ack receipt.
        if (acknowledged !== undefined && typeof acknowledged !== 'boolean') {
            return fail('newsletter-vote-invalid-response', 'the newsletter vote port answered with a non-boolean acknowledged value', { jid: channelJid });
        }
        if (acknowledged === false) {
            return fail('newsletter-vote-not-acknowledged', 'the newsletter vote port did not acknowledge the vote', { jid: channelJid });
        }
        // HB-1004 addendum 37: the receipt is built from the
        // validated snapshot, never from the vote object handed to
        // the port — a port mutating its argument used to falsify
        // the receipt's options and identity after the await.
        const receipt = { jid: channelJid, options: [...uniqueOptions], sentAt };
        if (typeof serverId === 'string') {
            receipt.serverId = serverId;
        }
        if (typeof id === 'string') {
            receipt.id = id;
        }
        return receipt;
    }
}
exports.NewsletterVotePoll = NewsletterVotePoll;
//# sourceMappingURL=newsletter-vote-poll.js.map