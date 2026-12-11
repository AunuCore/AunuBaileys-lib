"use strict";
// User status interactions (HB-977) — view and react on a person's
// status post (the broadcast status chat, `status@broadcast`). This
// is the USER status surface; channel status reactions live in
// newsletter-status.ts and follow a different, IQ-based pattern.
//
// Recorded wire facts this module implements (proven live in the
// recording this allocation comes from):
//   - View: ONE receipt stanza
//     { tag: 'receipt', attrs: { id, to: 'status@broadcast',
//       participant: <the author's exact address form>,
//       type: 'read', t: <seconds>, class: 'status' } }
//     with NO `addressing_mode` attribute — adding one makes the
//     server accept the stanza but the view never renders.
//   - React: the audience list (`statusJidList`) is SINGLE-DOMAIN —
//     [author, own] both in the LID domain or both in the
//     phone-number domain; a mixed audience is acknowledged but the
//     author never sees the reaction. The participant is the
//     author's exact form as the status arrived in, and again no
//     `addressing_mode` is stamped. Falling back to the author's
//     other address form is a caller retry decision for when a send
//     throws, not something this module does silently.
//   - One's OWN status is skipped: the server never shows the owner
//     as a viewer or liker of their own post, so both operations
//     refuse it at the boundary instead of sending a dead stanza.
//
// The reaction send itself rides the host's broadcast-capable send
// path (this tree's message service refuses broadcast targets, so
// there is no in-tree stanza send to reuse): this module allocates
// the recorded addressing plan — reaction content plus the
// single-domain audience list — and the view receipt, which is a
// plain stanza and is sent through the session port directly.
Object.defineProperty(exports, "__esModule", { value: true });
exports.makeUserStatusInteractor = exports.buildStatusReactionPlan = exports.buildStatusViewReceiptNode = void 0;
const identity_js_1 = require("../identity/identity.js");
const jid_js_1 = require("../kernel/codec/jid.js");
const errors_js_1 = require("../kernel/errors.js");
const status_store_js_1 = require("./status-store.js");
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`status-interactions/${code}`, message, context);
};
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const reqRecord = (value, what) => {
    if (!isRecord(value)) {
        fail('invalid-input', `${what} must be an object`, { what });
    }
    return value;
};
/**
 * HB-977 addendum 1: the own-status check compares user + server,
 * ignoring the device part — the device form (`628222:5@...`, the
 * usual creds.me.id shape) and the bare author form name the same
 * person, and an exact-string comparison let both the view and
 * the react through (the react audience then listed one person
 * twice). Unparseable values fall back to exact equality; the
 * domain check refuses them separately where it applies.
 */
const isSameUser = (a, b) => {
    if (a === b) {
        return true;
    }
    const parsedA = (0, jid_js_1.parseJid)(a);
    const parsedB = (0, jid_js_1.parseJid)(b);
    return parsedA !== undefined && parsedB !== undefined && parsedA.user === parsedB.user && parsedA.server === parsedB.server;
};
const reqString = (value, what) => {
    if (typeof value !== 'string' || value.length === 0) {
        fail('invalid-input', `${what} must be a non-empty string`, { what });
    }
    return value;
};
/** The addressing domain of a user address: 'lid' or 'pn'; anything else is not a user address. */
const domainOf = (address, what) => {
    const kind = (0, identity_js_1.classifyAddress)(address);
    if (kind === 'user-lid') {
        return 'lid';
    }
    if (kind === 'user-pn') {
        return 'pn';
    }
    return fail('invalid-address', `${what} must be a user address (phone-number or LID form), got "${address}"`, { address });
};
/**
 * Build the recorded status view receipt: a `read` receipt in the
 * `status` class addressed to the broadcast status chat, carrying
 * the author as participant in their exact form — and deliberately
 * NO `addressing_mode` attribute (see the header).
 */
const buildStatusViewReceiptNode = (input) => {
    const record = reqRecord(input, 'status view input');
    const id = reqString(record['id'], 'status view id');
    const author = reqString(record['author'], 'status view author');
    domainOf(author, 'status view author');
    const own = record['own'];
    if (own !== undefined) {
        reqString(own, 'status view own');
        if (isSameUser(own, author)) {
            fail('own-status', 'a status view on one\'s own status is skipped: the owner is never shown as a viewer of their own post');
        }
    }
    let timestampSeconds = Math.floor(Date.now() / 1000);
    const rawTimestamp = record['timestampSeconds'];
    if (rawTimestamp !== undefined) {
        if (typeof rawTimestamp !== 'number' || !Number.isSafeInteger(rawTimestamp) || rawTimestamp < 0) {
            fail('invalid-input', 'status view timestampSeconds must be a non-negative integer number of seconds');
        }
        timestampSeconds = rawTimestamp;
    }
    return {
        tag: 'receipt',
        attrs: {
            id,
            to: status_store_js_1.STATUS_BROADCAST_JID,
            participant: author,
            type: 'read',
            t: String(timestampSeconds),
            class: 'status'
        }
    };
};
exports.buildStatusViewReceiptNode = buildStatusViewReceiptNode;
/**
 * Build the recorded status reaction addressing plan. The audience
 * list is exactly [author, own] and both addresses must sit in ONE
 * domain — a mixed list is refused here rather than acknowledged
 * and silently unseen. Reacting to one's own status is refused
 * (own status is skipped, see the header).
 */
const buildStatusReactionPlan = (input) => {
    const record = reqRecord(input, 'status reaction input');
    const id = reqString(record['id'], 'status reaction id');
    const author = reqString(record['author'], 'status reaction author');
    const own = reqString(record['own'], 'status reaction own');
    if (isSameUser(own, author)) {
        fail('own-status', 'a reaction on one\'s own status is skipped: the owner is never shown as a liker of their own post');
    }
    const authorDomain = domainOf(author, 'status reaction author');
    const ownDomain = domainOf(own, 'status reaction own');
    if (authorDomain !== ownDomain) {
        fail('mixed-domain', 'a status reaction audience must be single-domain: author and own must both be LID form or both be phone-number form', {
            author,
            own
        });
    }
    const reaction = record['reaction'];
    if (reaction !== undefined && typeof reaction !== 'string') {
        fail('invalid-input', 'status reaction reaction must be a string when present');
    }
    return {
        content: {
            reaction: {
                key: { chat: status_store_js_1.STATUS_BROADCAST_JID, id, participant: author },
                text: reaction ?? ''
            }
        },
        statusJidList: [author, own],
        participant: author
    };
};
exports.buildStatusReactionPlan = buildStatusReactionPlan;
/**
 * Create the user status interactor bound to one session port. The
 * interactor holds no state beyond the port; create one per
 * session. The view is a plain receipt stanza, sent on sendNode;
 * the reaction is returned as its recorded addressing plan (see the
 * header for why the send is the host's).
 */
const makeUserStatusInteractor = (port) => {
    if (!port || typeof port !== 'object' || typeof port.sendNode !== 'function') {
        fail('invalid-port', 'makeUserStatusInteractor requires a session port with sendNode');
    }
    return {
        viewStatus(input) {
            const node = (0, exports.buildStatusViewReceiptNode)(input);
            port.sendNode(node);
            return node;
        },
        reactToStatus(input) {
            return (0, exports.buildStatusReactionPlan)(input);
        }
    };
};
exports.makeUserStatusInteractor = makeUserStatusInteractor;
//# sourceMappingURL=status-interactions.js.map